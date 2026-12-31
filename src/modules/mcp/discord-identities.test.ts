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
