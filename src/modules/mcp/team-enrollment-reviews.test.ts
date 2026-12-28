import { test, expect } from 'bun:test';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { EnrollmentReviews } from './team-enrollment-reviews';
import { TeamAccessController } from './team-access.controller';

test('review-only installations never enroll', async () => {
  const c = new TeamAccessController({} as never, {} as never, async () => []);
  await expect(c.enroll('owner', {})).rejects.toBeInstanceOf(NotFoundException);
});

test('only a fresh, explicit owner decision consumes the matching review', async () => {
  const store = new EnrollmentReviews();
  const entry = { ownerId: 'owner', teamId: 'team', conversationId: '10000000000000001',
    issuer: 'omb', subject: 'agent', expectedVersion: null, expires: Date.now() + 30000, impact: '{}' };
  expect(store.open({ ...entry, expires: 0 })).toBeUndefined();
  const body = { reviewId: store.open(entry), role: 'worker', confirm: true };
  let reads = 0;
  const db = { user: { findFirst: async ({ where }: { where: unknown }) => {
    expect(where).toEqual({ id: 'owner', isDemo: false });
    reads++;
    return null;
  } } } as never;
  const confirm = (data: unknown, owner = 'owner') => store.confirm(db, async () => [], owner, data);
  for (const fields of [{ confirm: false }, { subject: 'other' }, { role: 'admin' }, { ownerId: 'owner' }]) {
    await expect(confirm({ ...body, ...fields })).rejects.toBeInstanceOf(BadRequestException);
  }
  await expect(confirm(body, 'other')).rejects.toBeInstanceOf(ConflictException);
  expect(reads).toBe(0);
  await expect(confirm(body)).rejects.toBeInstanceOf(ConflictException);
  await expect(confirm(body)).rejects.toBeInstanceOf(ConflictException);
  expect(reads).toBe(1);
});
