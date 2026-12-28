import 'reflect-metadata';
import { expect, test } from 'bun:test';
import { UnauthorizedException } from '@nestjs/common';
import { TeamAccessController } from './team-access.controller';

test('owner preview distinguishes absent provider, verified empty and failed team reads', async () => {
  const db = { goalMcpTeam: {
    findMany: async ({ where }: { where: { ownerId: string } }) => {
      expect(where).toEqual({ ownerId: 'owner' });
      return [{ id: 'a' }, { id: 'b' }];
    },
    findUnique: async () => ({ id: 'owned' }),
  } } as never;
  const controller = new TeamAccessController(db, {} as never);
  await expect(controller.preview('')).rejects.toBeInstanceOf(UnauthorizedException);
  expect(await controller.preview('owner')).toEqual([
    { teamId: 'a', status: 'unavailable' }, { teamId: 'b', status: 'unavailable' },
  ]);
  const connected = new TeamAccessController(db, {} as never, async (owner, id) => {
    if (id === 'b' || owner !== 'owner') throw new Error('private details');
    return [];
  });
  expect(await connected.preview('owner')).toEqual([
    { teamId: 'a', status: 'ready', agents: [] }, { teamId: 'b', status: 'unavailable' },
  ]);
});
