import type { PrismaClient } from '@prisma/client';
import { issueTeamConnector } from './team-connector-issue';
import type { TeamConnectorHost } from './team-connector-reviews';
import { z } from 'zod';
import { createTeamGrantProvisioner, TeamGrantProvisioningError } from './team-grant-provisioner';
import type { CandidateLookup } from './team-enrollment-preview';

const snowflake = z.string().regex(/^[1-9][0-9]{16,19}$/);
const id = z.string().min(1).max(256).refine(s => s.trim() === s);
const policy = z.strictObject({
  ownerId: id, teamId: id, guildId: snowflake, accountId: id, issuer: id,
  access: z.literal('worker-tools').optional(),
  excluded: z.array(snowflake), validUntil: z.date(), revision: id,
});
const route = z.strictObject({
  guildId: snowflake, accountId: id, conversationId: snowflake, ancestors: z.array(snowflake),
  kind: z.enum(['text','thread']), subject: id, issuer: id, validUntil: z.date(),
  origin: z.enum(['discord','bound-goal']),
});
type Policy = z.infer<typeof policy>;
type Route = z.infer<typeof route>;
const deny = (): never => { throw new TeamGrantProvisioningError('not_authorized'); };

// Host-only. load must verify standing owner consent. current must authenticate
// the run, sender or Goal binding, visibility, opt-outs and complete ancestry.
// lookup independently verifies the stable one-to-one conversation principal.
type Ports = {
  load: () => Promise<Policy | null>;
  current: () => Promise<Route | null>;
  lookup: CandidateLookup;
};

async function prepare(db: PrismaClient, ports: Ports, host?: TeamConnectorHost) {
  async function resolve() {
    const p = policy.safeParse(await ports.load());
    const r = route.safeParse(await ports.current());
    if (!p.success || !r.success) return deny();
    if (host && (host.available() !== true || p.data.access !== 'worker-tools')) return deny();
    const { ownerId, teamId, issuer, revision } = p.data;
    const { guildId, accountId, conversationId, ancestors, subject, kind, origin } = r.data;
    if (guildId !== p.data.guildId || accountId !== p.data.accountId || issuer !== r.data.issuer ||
        (kind === 'thread' && !ancestors.length) || ancestors.includes(conversationId) ||
        [conversationId,...ancestors].some(v => p.data.excluded.includes(v))) return deny();
    const rows = (await ports.lookup(ownerId, teamId)).filter(v => v.conversationId === conversationId ||
      (v.issuer === issuer && v.subject === subject));
    const c = rows[0];
    if (rows.length !== 1 || c.ownerId !== ownerId || c.teamId !== teamId ||
        c.conversationId !== conversationId || c.issuer !== issuer || c.subject !== subject) return deny();
    const deadline = Math.min(+p.data.validUntil,+r.data.validUntil,+c.validUntil);
    if (!Number.isFinite(deadline) || deadline <= Date.now()) return deny();
    return { conversationId, binding: { ownerId, teamId, issuer, subject }, validUntil: new Date(deadline),
      key: JSON.stringify([ownerId,teamId,issuer,subject,revision,guildId,accountId,conversationId,ancestors,kind,origin]) };
  }
  const first = await resolve();
  const team = await db.goalMcpTeam.findFirst({ where: { id: first.binding.teamId,
    ownerId: first.binding.ownerId, owner: { isDemo: false } }, select: { id: true } });
  if (!team) return deny();
  const member = await createTeamGrantProvisioner<void>(db, {
    verifyOwnerAuthorization: async () => ({ ...first.binding, validUntil: first.validUntil,
      action: 'enroll_member', role: 'worker', expectedVersion: null }),
    resolveEnrollments: async () => {
      const live = await resolve();
      if (first.key !== live.key) return deny();
      return [{ ...live.binding, validUntil: live.validUntil, revokedAt: null }];
    },
    putSecret: async () => deny(),
  }).enrollMember(undefined);
  return { member, first, resolve };
}

export async function enrollGuildWorker(db: PrismaClient, ports: Ports) {
  return (await prepare(db, ports)).member;
}

// Fresh membership is the one-shot reservation. Never issue for an existing
// member, even after ambiguous delivery. The host must exclude pairing/pilot.
export async function connectNewGuildWorker(db: PrismaClient, ports: Ports, host: TeamConnectorHost) {
  if (!host || host.available() !== true) return deny();
  const { member, first, resolve } = await prepare(db, ports, host);
  const { binding, conversationId, validUntil } = first;
  if (member.role !== 'worker') return deny();
  async function current() {
    const live = await resolve();
    if (live.key !== first.key || host.available() !== true ||
        +live.validUntil < +validUntil || +validUntil <= Date.now()) return deny();
    return live;
  }
  let used = false;
  return issueTeamConnector<void>(db, {
    consume: async () => {
      if (used) return deny();
      used = true;
      await current();
      return { ...binding, action: 'issue', conversationId, memberId: member.id,
        enrollmentVersion: member.enrollmentVersion, role: 'worker',
        scope: 'goals:write', lifetimeSeconds: 86400, validUntil };
    },
    lookup: async () => {
      await current();
      return [{ ...binding, conversationId, validUntil }];
    },
    deliver: async (destination, token) => {
      await current();
      const receipt = await host.deliver(destination, token);
      await current();
      return receipt;
    },
  }, undefined);
}
