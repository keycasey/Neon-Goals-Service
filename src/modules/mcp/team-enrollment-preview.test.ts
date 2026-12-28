import { test, expect } from 'bun:test';
import { previewTeamEnrollment, pinnedConversationLookup } from './team-enrollment-preview';

const row = { ownerId: 'owner', teamId: 'team', issuer: 'omb', subject: 'agent',
  conversationId: '10000000000000001', validUntil: new Date(Date.now() + 60000) };
const binding = { ...row, links: [row] };
const db = { goalMcpTeam: { findUnique: async () => ({ id: 'team' }) } } as never;

test('unavailable is not an empty verified roster', async () => {
  for (const rows of [[row, row], [row, { ...row, subject: 'another' }],
    [row, { ...row, conversationId: '10000000000000002' }],
    [{ ...row, validUntil: new Date(0) }], [{ ...row, ownerId: 'other' }], [{ ...row, teamId: 'other' }]]) {
    expect(await previewTeamEnrollment(db, async () => rows, 'owner', 'team')).toEqual({ status: 'unavailable' });
  }
  expect(await previewTeamEnrollment(db, async () => [], 'owner', 'team')).toEqual({ status: 'ready', agents: [] });
});

test('mismatched or missing broker identity cannot substitute for an approved link', async () => {
  for (const live of [null, { ...row, subject: 'replacement' }, { ...row, issuer: 'other' },
    { ...row, conversationId: '10000000000000002' }]) {
    const lookup = pinnedConversationLookup(binding, async () => live);
    expect(await previewTeamEnrollment(db, lookup, 'owner', 'team')).toEqual({ status: 'unavailable' });
  }
  let calls = 0;
  const lookup = pinnedConversationLookup(binding, async () => { calls++; return row; });
  await expect(lookup('other', 'team')).rejects.toThrow('unavailable');
  await expect(lookup('owner', 'other')).rejects.toThrow('unavailable');
  expect(calls).toBe(0);
});
