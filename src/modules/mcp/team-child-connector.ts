import { childDisplaySnapshot } from './discord-display';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { childContext, createChildMember, currentChildChain, readChildApproval } from './team-child-approval';
import { issueTeamConnector, type Destination } from './team-connector-issue';
import { TEAM_GRANT_MAX_SECONDS, TeamGrantProvisioningError } from './team-grant-provisioner';

const lease = z.strictObject({
  profile: z.unknown().optional(),
  event: childContext, parentGrantId: childContext.shape.ownerId,
  memberId: childContext.shape.ownerId, enrollmentVersion: z.int().nonnegative(),
  validUntil: z.int().positive(),
});
const deny = (): never => { throw new TeamGrantProvisioningError('not_authorized'); };
type Ports = {
  // Independent owner custody and verified live Gateway identity. Never MCP arguments.
  consume: () => Promise<unknown>;
  current: () => Promise<unknown>;
  deliver: (event: z.infer<typeof childContext>, target: Readonly<Destination>,
    secret: string) => Promise<Readonly<Destination>>;
};

export async function connectChild(db: PrismaClient, userId: string, ports: Ports) {
  const parsed = lease.safeParse(await ports.consume());
  if (!parsed.success || parsed.data.event.ownerId !== userId) return deny();
  const initial = parsed.data;
  const { event, parentGrantId, memberId, enrollmentVersion } = initial;
  const { identity, ...route } = event;
  const { kind: _kind, ...pair } = identity;
  const { ownerId, teamId, issuer, conversationId } = route;
  const subject = identity.subjectId;
  async function current() {
    const check = lease.safeParse(await ports.current());
    if (!check.success || !isDeepStrictEqual({ ...check.data, profile: undefined }, { ...initial, profile: undefined }) || initial.validUntil <= Date.now()) return deny();
    const grant = await db.goalMcpGrant.findFirst({
      where: { id: parentGrantId, memberId, membershipVersion: enrollmentVersion,
        revokedAt: null, expiresAt: { gt: new Date() }, member: { issuer, teamId,
          subject: identity.parentSubjectId, enrollmentVersion, revokedAt: null,
          team: { ownerId, owner: { isDemo: false } } } },
      select: { scopes: true, expiresAt: true, member: { select: { childIncarnation: true } } },
    });
    if (!grant || grant.scopes.length !== 1) return deny();
    const scope = grant.scopes[0];
    if (scope !== 'goals:read' && scope !== 'goals:write') return deny();
    const incarnation = grant.member.childIncarnation;
    if (incarnation !== null && (incarnation !== identity.parentIncarnationId ||
        !await currentChildChain(db, ownerId, parentGrantId, memberId, incarnation, grant.scopes))) return deny();
    return { scope, validUntil: new Date(Math.min(initial.validUntil, +grant.expiresAt)) } as const;
  }
  const first = await current();
  const verify = async () => {
    if (!isDeepStrictEqual(first, await current())) return deny();
    return { memberId, enrollmentVersion, validUntil: +first.validUntil };
  };
  const worker = await createChildMember(db, userId, event, verify);
  if (!worker || worker.role !== 'worker') return deny();
  const key = JSON.stringify([teamId, worker.id, worker.enrollmentVersion, identity.incarnationId, parentGrantId]);
  const receipt = await issueTeamConnector<void>(db, {
    reservedGrantId: 'tg_' + createHash('sha256').update(key).digest('hex'),
    consume: async () => {
      await verify();
      return { ...first, ownerId, teamId, issuer, subject, conversationId, action:'issue',
        role:'worker', memberId:worker.id, enrollmentVersion:worker.enrollmentVersion,
        lifetimeSeconds: TEAM_GRANT_MAX_SECONDS };
    },
    lookup: async () => {
      await verify();
      return [{ ownerId, teamId, issuer, subject, conversationId, validUntil:first.validUntil }];
    },
    deliver: (target, secret) => ports.deliver(structuredClone(event), target, secret),
  }, undefined);
  // Guard rejects unbound child grants even if activation succeeded before a crash.
  await verify();
  await db.goalMcpChildApproval.create({ data: { ...route, ...pair, parentGrantId,
    memberId: worker.id, enrollmentVersion: worker.enrollmentVersion, grantId: receipt.grantId,
    scope: receipt.scope, expiresAt: receipt.expiresAt } });
  const result = await readChildApproval(db, userId, event);
  if (result?.route.grantId !== receipt.grantId) return deny();
  const display = childDisplaySnapshot({
    guildId: route.guildId, conversationId, incarnationId: identity.incarnationId,
    enrollmentVersion: worker.enrollmentVersion, profile: initial.profile,
  }, subject, identity.incarnationId, worker.enrollmentVersion);
  if (display) await db.goalMcpMember.updateMany({
    where: { id: worker.id, teamId, issuer, subject, childIncarnation: identity.incarnationId,
      enrollmentVersion: worker.enrollmentVersion, role: 'worker', revokedAt: null, team: { ownerId } },
    data: { discordDisplay: display },
  });
  return result;
}
