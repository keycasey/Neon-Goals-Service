import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { CandidateLookup } from './team-enrollment-preview';
import { createTeamGrantProvisioner, TeamGrantProvisioningError } from './team-grant-provisioner';

const id = z.string().min(1).max(256).refine(v => v.trim() === v);
const approval = z.strictObject({
  action: z.literal('issue'), ownerId: id, teamId: id, memberId: id,
  role: z.enum(['worker', 'orchestrator']), enrollmentVersion: z.number().int().nonnegative(),
  conversationId: z.string().regex(/^[0-9]{17,20}$/), issuer: id, subject: id,
  scope: z.enum(['goals:read', 'goals:write']), lifetimeSeconds: z.number().int().positive(),
  validUntil: z.date(),
});
type Approval = Readonly<z.infer<typeof approval>>;
export type Destination = Omit<Approval, 'action' | 'validUntil' | 'lifetimeSeconds'> & { grantId: string };
type Ports<Proof> = {
  // Trusted custody must consume the exact owner authorization once, even on failure.
  consume: (proof: Proof) => Promise<Approval | null>;
  lookup: CandidateLookup;
  reservedGrantId?: string;
  // Private connector only. Acknowledges durable placement, never echoes the token.
  deliver: (destination: Readonly<Destination>, token: string) => Promise<Readonly<Destination>>;
};
const deny = (): never => { throw new TeamGrantProvisioningError('not_authorized'); };

// Internal host entry only: no role, identity or target from MCP arguments.
export async function issueTeamConnector<Proof>(db: PrismaClient, ports: Ports<Proof>, proof: Proof) {
  let input: unknown;
  try { input = await ports.consume(proof); }
  catch { throw new TeamGrantProvisioningError('verification_unavailable'); }
  const parsed = approval.safeParse(input);
  if (!parsed.success) return deny();
  const a = parsed.data;
  const { action, validUntil, lifetimeSeconds, ...route } = a;
  const { ownerId, teamId, memberId, role, enrollmentVersion, issuer, subject, conversationId } = route;
  const binding = { ownerId, teamId, issuer, subject };
  let expiry = 0;
  async function verify() {
    const candidates = await ports.lookup(ownerId, teamId);
    const matches = candidates.filter(c => c.conversationId === conversationId ||
      (c.issuer === issuer && c.subject === subject));
    const row = matches[0];
    if (matches.length !== 1 || row.ownerId !== ownerId || row.teamId !== teamId ||
        row.issuer !== issuer || row.subject !== subject || row.conversationId !== conversationId ||
        !(row.validUntil instanceof Date)) return deny();
    const member = await db.goalMcpMember.findFirst({
      where: { id: memberId, teamId, issuer, subject, role, enrollmentVersion, revokedAt: null,
        team: { ownerId, owner: { isDemo: false } } },
      select: { id: true },
    });
    const now = Date.now();
    if (!member || !(row.validUntil.getTime() > now) || validUntil.getTime() <= now ||
        (expiry && row.validUntil.getTime() < expiry)) return deny();
    return row.validUntil.getTime();
  }
  const p = createTeamGrantProvisioner<Proof>(db, {
    reservedGrantId: ports.reservedGrantId,
    verifyOwnerAuthorization: async () => ({ ...binding, action, validUntil, lifetimeSeconds, scope: a.scope }),
    resolveEnrollments: async () => {
      expiry = await verify();
      return [{ ...binding, revokedAt: null, validUntil: new Date(expiry) }];
    },
    putSecret: async ({ grantId }, token) => {
      await verify();
      const target = Object.freeze({ ...route, grantId });
      const ack = await ports.deliver(target, token);
      if (!ack || Object.keys(target).some(k => ack[k] !== target[k])) return deny();
      await verify();
    },
  });
  return p.issue(proof);
}
