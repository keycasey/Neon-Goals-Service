import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const snow = z.string().regex(/^[1-9][0-9]{16,19}$/);
const identity = z.strictObject({
  kind: z.literal('child'), subjectId: z.uuidv4(), incarnationId: z.uuidv4(),
  parentSubjectId: z.uuidv4(), parentIncarnationId: z.uuidv4(),
}).refine(x => x.subjectId !== x.parentSubjectId && x.incarnationId !== x.parentIncarnationId);
export const childContext = z.strictObject({
  ownerId: id, teamId: id, guildId: snow, accountId: id, conversationId: snow,
  issuer: z.string().regex(/^\S{1,256}$/), revision: id, identity,
});

// Internal only. The owner comes from trusted Service authentication; a native
// run is a lookup key, not consent. No record is created by discovery.
export async function readChildApproval(
  db: Pick<PrismaClient, 'goalMcpChildApproval'>, userId: string, input: unknown,
) {
  const parsed = childContext.safeParse(input);
  if (!parsed.success || parsed.data.ownerId !== userId) return null;
  const { identity: who, ...route } = parsed.data;
  const { kind: _kind, ...pair } = who;
  const rows = await db.goalMcpChildApproval.findMany({
    where: {
      ...route, ...pair, revokedAt: null, expiresAt: { gt: new Date() },
      parentGrant: { revokedAt: null, expiresAt: { gt: new Date() }, member: {
        teamId: route.teamId, issuer: route.issuer, subject: who.parentSubjectId,
        revokedAt: null, team: { ownerId: userId, owner: { isDemo: false } },
      } },
      grant: { revokedAt: null, expiresAt: { gt: new Date() }, member: {
        teamId: route.teamId, issuer: route.issuer, subject: who.subjectId, role: 'worker',
        childIncarnation: who.incarnationId, childParentSubject: who.parentSubjectId,
        childParentIncarnation: who.parentIncarnationId,
        revokedAt: null, team: { ownerId: userId, owner: { isDemo: false } },
      } },
    },
    select: {
      grantId: true, memberId: true, enrollmentVersion: true, scope: true, expiresAt: true,
      parentGrant: { select: {
        membershipVersion: true, scopes: true, expiresAt: true,
        member: { select: { enrollmentVersion: true } },
      } },
      grant: { select: {
        memberId: true, membershipVersion: true, scopes: true, expiresAt: true,
        member: { select: { enrollmentVersion: true } },
      } },
    }, take: 2,
  });
  if (rows.length !== 1) return null;
  const { parentGrant, grant, grantId, memberId, enrollmentVersion, scope, expiresAt } = rows[0];
  if (parentGrant.member.enrollmentVersion !== parentGrant.membershipVersion ||
      parentGrant.scopes.length !== 1 || parentGrant.scopes[0] !== scope ||
      parentGrant.expiresAt.getTime() < expiresAt.getTime() ||
      grant.memberId !== memberId || grant.membershipVersion !== enrollmentVersion ||
      grant.member.enrollmentVersion !== enrollmentVersion || enrollmentVersion < 0 ||
      (scope !== 'goals:read' && scope !== 'goals:write') ||
      grant.scopes.length !== 1 || grant.scopes[0] !== scope ||
      grant.expiresAt.getTime() !== expiresAt.getTime() || expiresAt.getTime() <= Date.now()) return null;
  const { ownerId, teamId, conversationId, issuer, revision, guildId, accountId } = route;
  return { identity: who, guildId, accountId, revision, validUntil: expiresAt.getTime(),
    route: { ownerId, teamId, conversationId, issuer, subject: who.subjectId, role: 'worker' as const,
      grantId, memberId, enrollmentVersion, scope } };
}

// Internal only: consume a committed retirement, never a caller-supplied label.
// Member identity survives grant expiry. Do not delete the team's owning User.
export async function retireChildMember(db: PrismaClient, userId: string, input: unknown) {
  const parsed = childContext.safeParse(input);
  if (!parsed.success || parsed.data.ownerId !== userId) return false;
  const { teamId, issuer, identity } = parsed.data;
  const { subjectId, incarnationId, parentSubjectId, parentIncarnationId } = identity;
  return db.$transaction(async tx => {
    const where = {
      teamId, issuer, subject: subjectId, role: 'worker' as const,
      childIncarnation: incarnationId, childParentSubject: parentSubjectId,
      childParentIncarnation: parentIncarnationId, team: { ownerId: userId },
    };
    const member = await tx.goalMcpMember.findFirst({ where, select: { id: true } });
    if (!member) return false;
    await tx.goal.updateMany({
      where: { userId, mcpTeamId: teamId, mcpAssigneeId: member.id },
      data: { mcpAssigneeId: null, mcpSharingVersion: { increment: 1 } },
    });
    await tx.goalMcpMember.delete({ where: { id: member.id, ...where } });
    return true;
  }, { isolationLevel: 'Serializable' });
}

// Validate every link, including nested subagents. No child can fall back to
// ordinary team-token handling when a parent binding disappears.
export async function currentChildChain(
  db: Pick<PrismaClient, 'goalMcpChildApproval'>, ownerId: string, grantId: string,
  memberId: string, incarnation: string, scopes: string[],
) {
  const seen = new Set<string>();
  while (!seen.has(grantId)) {
    seen.add(grantId);
    const row = await db.goalMcpChildApproval.findUnique({
      where: { grantId },
      include: { parentGrant: { select: { memberId: true, member: { select: { childIncarnation: true } } } } },
    });
    if (!row || row.ownerId !== ownerId || row.memberId !== memberId ||
        row.incarnationId !== incarnation || scopes.length !== 1 || row.scope !== scopes[0]) return false;
    const { teamId, guildId, accountId, conversationId, issuer, revision, subjectId,
      incarnationId, parentSubjectId, parentIncarnationId } = row;
    const active = await readChildApproval(db, ownerId, {
      ownerId, teamId, guildId, accountId, conversationId, issuer, revision,
      identity: { kind: 'child', subjectId, incarnationId, parentSubjectId, parentIncarnationId },
    });
    if (active?.route.grantId !== grantId || active.route.memberId !== memberId) return false;
    const parent = row.parentGrant.member;
    if (parent.childIncarnation === null) return true;
    if (parent.childIncarnation !== parentIncarnationId) return false;
    incarnation = parentIncarnationId;
    memberId = row.parentGrant.memberId;
    grantId = row.parentGrantId;
  }
  return false;
}

// Only for a trusted committed spawn. The verifier must resolve both live
// identities and the exact Service parent; a conversation is not a principal.
export async function createChildMember(
  db: PrismaClient, userId: string, input: unknown,
  verifySpawn: (event: z.infer<typeof childContext>) => Promise<{
    memberId: string; enrollmentVersion: number; validUntil: number;
  } | null>,
) {
  const parsed = childContext.safeParse(input);
  if (!parsed.success || parsed.data.ownerId !== userId) return null;
  const { teamId, issuer, identity: who, guildId, accountId } = parsed.data;
  if (issuer !== 'discord:' + guildId + ':' + accountId) return null;
  const proof = await verifySpawn(structuredClone(parsed.data));
  if (!proof || !id.safeParse(proof.memberId).success ||
      !Number.isSafeInteger(proof.enrollmentVersion) || !Number.isSafeInteger(proof.validUntil) ||
      proof.validUntil <= Date.now()) return null;
  return db.$transaction(async tx => {
    const parent = await tx.goalMcpMember.findFirst({
      where: { id: proof.memberId, teamId, issuer, subject: who.parentSubjectId,
        enrollmentVersion: proof.enrollmentVersion, revokedAt: null,
        team: { ownerId: userId, owner: { isDemo: false } } },
      select: { childIncarnation: true },
    });
    if (!parent || (parent.childIncarnation !== null &&
        parent.childIncarnation !== who.parentIncarnationId)) return null;
    const key = { teamId, issuer, subject: who.subjectId };
    const binding = { ...key, childIncarnation: who.incarnationId,
      childParentSubject: who.parentSubjectId, childParentIncarnation: who.parentIncarnationId,
      role: 'worker' as const };
    const select = { id: true, enrollmentVersion: true, role: true, teamId: true };
    const existing = await tx.goalMcpMember.findUnique({ where: { teamId_issuer_subject: key }, select });
    if (proof.validUntil <= Date.now()) return null;
    if (existing) return tx.goalMcpMember.findFirst({ where: { ...binding, revokedAt: null }, select });
    return tx.goalMcpMember.create({ data: binding, select });
  }, { isolationLevel: 'Serializable' });
}
