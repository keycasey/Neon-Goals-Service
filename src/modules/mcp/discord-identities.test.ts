import 'reflect-metadata';
import { expect, test } from 'bun:test';
import { UnauthorizedException } from '@nestjs/common';
import { TeamAccessController } from './team-access.controller';

test('only active owner Discord memberships on the matching guild are listed', async () => {
  const guildId = '111111111111111111';
  const row = { teamId: 'guild_' + guildId, issuer: 'discord:' + guildId + ':default',
    subject: '222222222222222222', role: 'worker' };
  const db = { goalMcpMember: { findMany: async ({ where }: any) => {
    expect(where.team).toEqual({ ownerId: 'owner', owner: { isDemo: false } });
    expect(where.revokedAt).toBeNull();
    return [row, { ...row, teamId: 'other' }, { ...row, subject: 'private' },
      { ...row, issuer: 'other' }, { ...row, role: 'unknown' }];
  } } };
  const api = new TeamAccessController(db as never, {} as never);
  await expect(api.discordIdentities('')).rejects.toBeInstanceOf(UnauthorizedException);
  expect(await api.discordIdentities('owner')).toEqual([{ guildId, conversationId: row.subject, role: row.role }]);
});

import { displayProfiles } from './discord-display';
test('shared channel profiles omit host IDs and reject stale or ambiguous snapshots', () => {
  const guildId = '111111111111111111', conversationId = '222222222222222222';
  const profiles = ['One','Two'].map((alias,i) => ({ alias, subjectId: crypto.randomUUID(),
    avatarUrl: 'https://cdn.discordapp.com/avatars/' + conversationId + '/' + String(i).repeat(32) + '.png' }));
  const s = { guildId, conversationId, enrollmentVersion: 1, observedAt: Date.now(), profiles };
  const read = (input: unknown) => displayProfiles(input, guildId, conversationId, 1);
  expect(read(s)).toEqual(profiles.map(p => ({ displayName: p.alias, avatarUrl: p.avatarUrl })));
  expect(read({ ...s, enrollmentVersion: 0 })).toEqual([]);
  expect(read({ ...s, conversationId: guildId })).toEqual([]);
  expect(read({ ...s, profiles: [profiles[0],profiles[0]] })).toEqual([]);
  expect(read({ ...s, profiles: [{ ...profiles[0], avatarUrl: 'https://example.com/track' }] })).toEqual([]);
});

test('accepts only the exact published Gang parent portrait path', () => {
  const guildId = '111111111111111111', conversationId = '222222222222222222';
  const url = 'https://goals.keycasey.com/gang/' + 'a'.repeat(64) + '/parent.png';
  const read = (avatarUrl: string) => displayProfiles({
    guildId, conversationId, enrollmentVersion: 1, observedAt: Date.now(),
    profiles: [{ subjectId: crypto.randomUUID(), alias: 'One', avatarUrl }],
  }, guildId, conversationId, 1);
  expect(read(url)).toEqual([{ displayName: 'One', avatarUrl: url }]);
  for (const bad of [url + '?track', url + '#hash', url.replace('.com/', '.com.invalid/'),
    url.replace('https:', 'http:'), url.replace('aa/', 'a/'), url.replace('parent', 'other')]) {
    expect(read(bad)).toEqual([]);
  }
});
