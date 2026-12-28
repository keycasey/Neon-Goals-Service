import 'reflect-metadata';
import { expect, test } from 'bun:test';
import { UnauthorizedException } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { TeamAccessController } from './team-access.controller';

test('requires owner JWT and refuses a missing owner before querying', async () => {
  expect(Reflect.getMetadata('__guards__', TeamAccessController)).toContain(JwtAuthGuard);
  await expect(new TeamAccessController({} as never, {} as never).summary(''))
    .rejects.toBeInstanceOf(UnauthorizedException);
});

test('counts memberships once per scope, not old versions or duplicate grants', async () => {
  const grant = { membershipVersion: 1, scopes: ['goals:read'] };
  const db = { goalMcpTeam: { findMany: async ({ where, select }: any) => {
    expect(where).toEqual({ ownerId: 'owner' });
    expect(select.members.where).toEqual({ revokedAt: null });
    expect(select.members.select.grants.where).toEqual({ revokedAt: null, expiresAt: { gt: expect.any(Date) } });
    return [{ _count: { goals: 2 }, members: [
      { role: 'worker', enrollmentVersion: 1, grants: [grant, grant] },
      { role: 'orchestrator', enrollmentVersion: 2, grants: [grant] },
    ] }];
  } } };
  const controller = new TeamAccessController(db as never, { get: () => 'false' } as never);
  expect(await controller.summary('owner')).toEqual({
    teamCount: 1, memberships: 2, orchestrators: 1, withReadGrant: 1,
    withWriteGrant: 0, sharedGoals: 2, teamToolsEnabled: false,
  });
});
