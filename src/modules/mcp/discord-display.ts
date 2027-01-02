import { reconcileGuildRoster } from './team-guild-roster';
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';

const snow = z.string().regex(/^[1-9][0-9]{16,19}$/);
const profile = z.strictObject({
  subjectId: z.string().uuid(),
  alias: z.string().trim().min(1).max(80).regex(/^[\p{L}\p{N} ._#'-]+$/u),
  avatarUrl: z.union([
    z.string().regex(/^https:\/\/cdn\.discordapp\.com\/avatars\/[1-9][0-9]{16,19}\/(?:a_)?[a-f0-9]{32}\.(?:png|webp|gif)$/),
    z.string().regex(/^https:\/\/goals\.keycasey\.com\/gang\/[a-f0-9]{64}\/parent\.png$/),
  ]),
});
const snapshot = z.strictObject({
  guildId: snow, conversationId: snow, enrollmentVersion: z.number().int().nonnegative(),
  observedAt: z.number().int().positive(), profiles: z.array(profile).max(128),
}).refine(s => new Set(s.profiles.map(p => p.subjectId)).size === s.profiles.length &&
  new Set(s.profiles.map(p => p.alias.toLowerCase())).size === s.profiles.length);

// Only the trusted host supplies a complete, currently admitted root set. No HTTP writer.
// A display update never changes team membership, role or authorization.
export async function replaceDiscordDisplay(db: PrismaClient, ownerId: string, input: unknown) {
  return db.$transaction(tx => writeDiscordDisplay(tx, ownerId, input), { isolationLevel: 'Serializable' });
}

async function writeDiscordDisplay(tx: Prisma.TransactionClient, ownerId: string, input: unknown) {
  const s = snapshot.parse(input);
  const now = Date.now();
  if (!ownerId || s.observedAt > now || now - s.observedAt > 120000) throw Error('Stale display');
  const where = { teamId: 'guild_' + s.guildId, team: { ownerId, owner: { isDemo: false } },
    issuer: 'discord:' + s.guildId + ':default', subject: s.conversationId,
    enrollmentVersion: s.enrollmentVersion, revokedAt: null };
  const member = await tx.goalMcpMember.findFirstOrThrow({ where, select: { id: true, discordDisplay: true } });
  const old = snapshot.safeParse(member.discordDisplay);
  if (old.success && old.data.enrollmentVersion === s.enrollmentVersion &&
      old.data.observedAt >= s.observedAt) throw Error('Outdated display');
  await tx.goalMcpMember.update({ where: { id: member.id, ...where }, data: { discordDisplay: s } });
}

export function displayProfiles(input: unknown, guildId: string, conversationId: string, version: number) {
  const s = snapshot.safeParse(input);
  if (!s.success || s.data.guildId !== guildId || s.data.conversationId !== conversationId ||
      s.data.enrollmentVersion !== version) return [];
  return s.data.profiles.map(({ alias, avatarUrl }) => ({ displayName: alias, avatarUrl }));
}

// One host observation per invocation, just like automatic enrollment. Keep the
// pinned enrollment module unchanged; display failures never roll back enrollment.
export async function reconcileDiscordDisplay(db: PrismaClient,
  policy: { githubId: string; guildId: string; accountId: string; teamId: string;
    excluded: string[]; orchestrators: string[] },
  route: { conversationId: string; checkedAt: number },
  exported: unknown,
) {
  const p = structuredClone(policy);
  const r = structuredClone(route);
  const result = await reconcileGuildRoster(db, p, [r]);
  if (exported === undefined || result.active !== 1) return result;
  const display = snapshot.parse(exported);
  if (p.accountId !== 'default' || p.teamId !== 'guild_' + p.guildId ||
      display.guildId !== p.guildId || display.conversationId !== r.conversationId ||
      display.observedAt < r.checkedAt) throw Error('Invalid profile observation');
  await db.$transaction(async tx => {
    const owner = await tx.user.findFirstOrThrow({
      where: { githubId: p.githubId, isDemo: false }, select: { id: true },
    });
    await writeDiscordDisplay(tx, owner.id, display);
  }, { isolationLevel: 'Serializable' });
  return result;
}

// Stored on the individual worker, not in the root snapshot. Only the
// committed host lease supplies this profile. Display is never grant proof.
const childDisplay = z.strictObject({
  guildId: snow, conversationId: snow, incarnationId: z.uuidv4(),
  enrollmentVersion: z.int().nonnegative(), profile,
});

export function childDisplaySnapshot(value: unknown, subject: string, incarnation: string, version: number) {
  const parsed = childDisplay.safeParse(value);
  if (!parsed.success || parsed.data.incarnationId !== incarnation ||
      parsed.data.enrollmentVersion !== version || parsed.data.profile.subjectId !== subject) return null;
  return parsed.data;
}
