import type { PrismaClient } from '@prisma/client';

// Server-side lookup only. The adapter owns the owner/team allowlist and
// conversation lookup. Neither the browser nor the model supplies principals.
type Candidate = Readonly<{
  ownerId: string;
  teamId: string;
  conversationId: string;
  issuer: string;
  subject: string;
  validUntil: Date;
  profile?: ApprovedProfile;
  // Only supplied by the protected team host, not the OMB roster.
  authorizedRole?: 'worker' | 'orchestrator';
}>;

// Supplied by the trusted webhook profile source, never by an agent or a browser.
type ApprovedProfile = Readonly<{
  ownerId: string; teamId: string; issuer: string; subject: string;
  conversationId: string; displayName: string; validUntil: Date;
}>;

function presentation(c: Candidate) {
  const p = c.profile;
  if (!p || p.ownerId !== c.ownerId || p.teamId !== c.teamId || p.issuer !== c.issuer
    || p.subject !== c.subject || p.conversationId !== c.conversationId
    || !(p.validUntil instanceof Date) || !(p.validUntil.getTime() > Date.now())
    || typeof p.displayName !== 'string' || p.displayName.trim() !== p.displayName
    || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} .’'_-]{0,79}$/u.test(p.displayName)) return {};
  return { displayName: p.displayName };
}

export type CandidateLookup = (ownerId: string, teamId: string) => Promise<readonly Candidate[]>;

export type EnrollmentSnapshot = Readonly<{
  ownerId: string; teamId: string; issuer: string; subject: string; conversationId: string;
  expectedVersion: number | null; expires: number; impact: string;
}>;

export async function previewTeamEnrollment(
  db: Pick<PrismaClient, 'goalMcpTeam' | 'goalMcpMember' | 'goal'>,
  lookup: CandidateLookup,
  ownerId: string,
  teamId: string,
  review?: (snapshot: EnrollmentSnapshot) => string | undefined,
) {
  const unavailable = { status: 'unavailable' } as const;
  if (!ownerId || !teamId) return unavailable;
  const team = await db.goalMcpTeam.findUnique({
    where: { id_ownerId: { id: teamId, ownerId } }, select: { id: true },
  });
  if (!team) return unavailable;

  let candidates: readonly Candidate[];
  try {
    candidates = await lookup(ownerId, teamId);
  } catch {
    return unavailable;
  }
  if (!Array.isArray(candidates)) return unavailable;
  const conversations = new Set<string>();
  const identities = new Set<string>();
  const rows: Candidate[] = [];
  for (const c of candidates) {
    if (!c || c.ownerId !== ownerId || c.teamId !== teamId
      || typeof c.conversationId !== 'string' || !/^[0-9]{17,20}$/.test(c.conversationId)
      || ![c.issuer, c.subject].every(v => typeof v === 'string' && v && v.trim() === v)
      || !(c.validUntil instanceof Date) || !(c.validUntil.getTime() > Date.now())) return unavailable;
    const identity = JSON.stringify([c.issuer, c.subject]);
    if (conversations.has(c.conversationId) || identities.has(identity)) return unavailable;
    conversations.add(c.conversationId);
    identities.add(identity);
    rows.push({ ...c, validUntil: new Date(c.validUntil) });
  }
  if (!rows.length) return { status: 'ready', agents: [] } as const;

  const members = await db.goalMcpMember.findMany({
    where: { teamId, team: { ownerId }, OR: rows.map(({ issuer, subject }) => ({ issuer, subject })) },
    select: { id: true, enrollmentVersion: true, issuer: true, subject: true, role: true, revokedAt: true },
  });
  const groups = await db.goal.groupBy({
    by: ['mcpAssigneeId'], where: { userId: ownerId, mcpTeamId: teamId }, _count: { _all: true },
  });
  if (rows.some(c => c.validUntil.getTime() <= Date.now())) return unavailable;
  const counts = new Map(groups.map(g => [g.mcpAssigneeId, g._count._all]));
  const unassigned = counts.get(null) ?? 0;
  const all = groups.reduce((n, group) => n + group._count._all, 0);
  const agents = rows.map(c => {
    const member = members.find(m => m.issuer === c.issuer && m.subject === c.subject);
    const assigned = member ? counts.get(member.id) ?? 0 : 0;
    const card = {
      conversationId: c.conversationId,
      ...presentation(c),
      membership: !member ? 'new' : member.revokedAt ? 'revoked' : 'enrolled',
      currentRole: member && !member.revokedAt ? member.role : null,
      assignedGoals: assigned,
      workerGoals: assigned + unassigned,
      orchestratorGoals: all,
    };
    if (!review) return card;
    if (card.membership === 'enrolled') return { ...card, memberId: member.id };
    const reviewId = review({
      ownerId, teamId, issuer: c.issuer, subject: c.subject, conversationId: c.conversationId,
      expectedVersion: member?.enrollmentVersion ?? null, expires: c.validUntil.getTime(),
      impact: JSON.stringify(card),
    });
    return reviewId ? { ...card, reviewId } : card;
  });
  return { status: 'ready', agents } as const;
}

// Configured by a trusted integration, never from HTTP request fields.
// A missing or replaced identity invalidates the snapshot, not just one row.
export function pinnedConversationLookup(
  binding: Readonly<{
    ownerId: string; teamId: string; issuer: string; validUntil: Date;
    profiles?: readonly ApprovedProfile[];
    links: readonly Readonly<{ conversationId: string; subject: string }>[];
  }>,
  read: (conversationId: string) => Promise<Pick<Candidate, 'conversationId' | 'issuer' | 'subject'> | null>,
): CandidateLookup {
  const { ownerId, teamId, issuer } = binding;
  const expires = binding.validUntil.getTime();
  const profiles = (binding.profiles ?? []).map(p => ({
    ...p, validUntil: p.validUntil instanceof Date ? new Date(p.validUntil) : new Date(0),
  }));
  const links = binding.links.map(({ conversationId, subject }) => ({ conversationId, subject }));
  return async (owner, team) => {
    if (owner !== ownerId || team !== teamId || !(expires > Date.now())) throw new Error('unavailable');
    const candidates: Candidate[] = [];
    for (const { conversationId, subject } of links) {
      const live = await read(conversationId);
      if (!live || live.conversationId !== conversationId || live.issuer !== issuer || live.subject !== subject) {
        throw new Error('unavailable');
      }
      const matches = profiles.filter(p => p.ownerId === ownerId && p.teamId === teamId
        && p.issuer === issuer && p.subject === subject && p.conversationId === conversationId);
      candidates.push({ ownerId, teamId, issuer, conversationId, subject, validUntil: new Date(expires),
        profile: matches.length === 1 ? matches[0] : undefined });
    }
    if (!(expires > Date.now())) throw new Error('unavailable');
    return candidates;
  };
}
