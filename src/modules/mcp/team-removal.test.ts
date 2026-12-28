import { expect, test } from 'bun:test';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { TeamAccessController } from './team-access.controller';
import { EnrollmentReviews } from './team-enrollment-reviews';

test('removal requires enabled management, owner scope and explicit versioned confirmation', async () => {
  const off = new TeamAccessController({} as never, {} as never);
  await expect(off.members('owner')).rejects.toBeInstanceOf(NotFoundException);
  await expect(off.revoke('owner', {})).rejects.toBeInstanceOf(NotFoundException);
  const db = { goalMcpMember: { findFirst: async ({ where }: { where: unknown }) => {
    expect(where).toEqual({ team: { ownerId: 'owner', owner: { isDemo: false } },
      id: 'member', enrollmentVersion: 3, revokedAt: null });
    return null;
  } } } as never;
  const service = new EnrollmentReviews();
  const decision = { memberId: 'member', expectedVersion: 3, confirm: true };
  for (const change of [{ confirm: false }, { expectedVersion: -1 }, { ownerId: 'other' }]) {
    await expect(service.revoke(db, 'owner', { ...decision, ...change })).rejects.toBeInstanceOf(BadRequestException);
  }
  await expect(service.revoke(db, 'owner', decision)).rejects.toBeInstanceOf(ConflictException);
});
