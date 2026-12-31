import 'reflect-metadata';
import { test, expect } from 'bun:test';
import { PrismaClient } from '@prisma/client';
import { TeamAccessController } from './team-access.controller';
import { reconcileDiscordDisplay, replaceDiscordDisplay } from './discord-display';

const url = process.env.DISPLAY_TEST_DATABASE_URL;
test.skipIf(!url)('host display replacement respects owner, version, ordering and revocation', async () => {
  expect(new URL(url!).hostname).toBe('127.0.0.1');
  expect(new URL(url!).pathname).toBe('/display_fixture');
  const db = new PrismaClient({ datasourceUrl: url });
  const guildId = '111111111111111111', conversationId = '222222222222222222';
  const teamId = 'guild_' + guildId;
  const api = new TeamAccessController(db as never, {} as never);
  const ownerId = crypto.randomUUID();
  const s = { guildId, conversationId, observedAt: Date.now(), enrollmentVersion: 0,
    profiles: ['One','Two'].map((alias,i) => ({ alias, subjectId: crypto.randomUUID(),
      avatarUrl: 'https://cdn.discordapp.com/avatars/' + conversationId + '/' + String(i).repeat(32) + '.png' })) };
  try {
    await db.user.create({ data: { id: ownerId, email: ownerId + '@example.test', name: 'Owner', githubId: '12345678' } });
    await db.goalMcpTeam.create({ data: { id: teamId, ownerId } });
    const { id } = await db.goalMcpMember.create({ data: { teamId, subject: conversationId,
      issuer: 'discord:' + guildId + ':default', role: 'worker' } });
    await expect(replaceDiscordDisplay(db, 'other', s)).rejects.toThrow();
    await replaceDiscordDisplay(db, ownerId, s);
    await expect(replaceDiscordDisplay(db, ownerId, s)).rejects.toThrow();
    expect(await api.discordIdentities('other')).toEqual([]);
    expect((await api.discordIdentities(ownerId))[0]?.profiles).toHaveLength(2);
    const policy = { githubId: '12345678', teamId, guildId, accountId: 'default', excluded: [], orchestrators: [] };
    const routes = [{ guildId, conversationId, accountId: 'default', kind: 'text', ancestors: [],
      checkedAt: s.observedAt, everyoneCanView: true }];
    const sync = (value?: typeof s) => reconcileDiscordDisplay(db, policy, routes[0]!, value);
    await sync();
    expect((await api.discordIdentities(ownerId))[0]?.profiles).toHaveLength(2);
    await expect(sync({ ...s, conversationId: guildId })).rejects.toThrow();
    await expect(sync({ ...s, enrollmentVersion: 9, observedAt: Date.now() })).rejects.toThrow();
    await sync({ ...s, observedAt: Date.now(), profiles: s.profiles.slice(1) });
    expect((await api.discordIdentities(ownerId))[0]?.profiles).toEqual([
      { displayName: 'Two', avatarUrl: s.profiles[1]!.avatarUrl },
    ]);
    await sync({ ...s, observedAt: Date.now(), profiles: [] });
    expect((await api.discordIdentities(ownerId))[0]?.profiles).toBeUndefined();
    await sync({ ...s, observedAt: Date.now() });
    await db.goalMcpMember.update({ where: { id }, data: { enrollmentVersion: 1 } });
    expect((await api.discordIdentities(ownerId))[0]?.profiles).toBeUndefined();
    await db.goalMcpMember.update({ where: { id }, data: { revokedAt: new Date() } });
    await expect(replaceDiscordDisplay(db, ownerId, { ...s, enrollmentVersion: 1 })).rejects.toThrow();
    expect(await api.discordIdentities(ownerId)).toEqual([]);
  } finally {
    await db.user.deleteMany({ where: { id: ownerId } });
    await db.$disconnect();
  }
});
