import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';

const snow = z.string().regex(/^[1-9][0-9]{16,19}$/);
const name = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const policy = z.strictObject({
  githubId: z.string().regex(/^[1-9][0-9]*$/), teamId: name, guildId: snow,
  accountId: name, excluded: z.array(snow), orchestrators: z.array(snow),
});
const observed = z.strictObject({
  guildId: snow, accountId: name, conversationId: snow,
  kind: z.enum(['text','thread']), ancestors: z.array(snow).max(2),
  everyoneCanView: z.literal(true), checkedAt: z.number().int().positive(),
});

// Host-only: policy comes from the operator, observations from authenticated
// Discord metadata, never an HTTP request, prompt or stored session transcript.
// The same operation accepts one live discovery or a bounded inventory snapshot.
// No grant, bearer, reassignment, role change or reactivation on this path.
export async function reconcileGuildRoster(db: PrismaClient, authorization: unknown, snapshot: unknown) {
  const p = policy.parse(authorization);
  const routes = z.array(observed).min(1).max(1000).parse(snapshot);
  const issuer = 'discord:' + p.guildId + ':' + p.accountId;
  const seen = new Set<string>();
  const check = () => {
    const now = Date.now();
    for (const r of routes) {
      const ids = [r.conversationId, ...r.ancestors];
      if (r.guildId !== p.guildId || r.accountId !== p.accountId ||
          r.checkedAt > now + 5000 || now - r.checkedAt > 120000 ||
          new Set(ids).size !== ids.length || ids.some(id => p.excluded.includes(id)) ||
          (r.kind === 'thread' ? !r.ancestors.length : r.ancestors.length > 1))
        throw Error('Invalid guild observation');
    }
  };
  for (const r of routes) seen.add(r.conversationId);
  if (seen.size !== routes.length) throw Error('Ambiguous guild observation');
  check();
  return db.$transaction(async tx => {
    const owner = await tx.user.findFirstOrThrow({
      where: { githubId: p.githubId, isDemo: false }, select: { id: true },
    });
    const teams = await tx.goalMcpTeam.findMany({ where: { ownerId: owner.id }, select: { id: true } });
    if (!teams.length) await tx.goalMcpTeam.create({ data: { ownerId: owner.id, id: p.teamId } });
    else if (!teams.some(t => t.id === p.teamId)) throw Error('Team mismatch');
    const teamId = p.teamId;
    const read = () => tx.goalMcpMember.findMany({
      where: { teamId, issuer, subject: { in: [...seen] } },
      select: { subject: true, role: true, revokedAt: true },
    });
    const before = await read();
    const missing = routes.filter(r => !before.some(m => m.subject === r.conversationId));
    const role = (id: string) => p.orchestrators.includes(id) ? 'orchestrator' as const : 'worker' as const;
    if (missing.length) await tx.goalMcpMember.createMany({ data: missing.map(r => ({
      teamId, issuer, subject: r.conversationId, role: role(r.conversationId),
    })) });
    const after = await read();
    check();
    if (after.length !== seen.size) throw Error('Incomplete roster');
    return { created: missing.length, existing: before.length,
      revoked: after.filter(m => m.revokedAt).length,
      conflicts: after.filter(m => !m.revokedAt && m.role !== role(m.subject)).length,
      active: after.filter(m => !m.revokedAt && m.role === role(m.subject)).length };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
