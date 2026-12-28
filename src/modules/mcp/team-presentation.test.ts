import { test, expect } from 'bun:test';
import { previewTeamEnrollment, pinnedConversationLookup } from './team-enrollment-preview';

test('only one exact current profile can label a verified conversation; roles and counts stay unchanged', async () => {
  const row = { ownerId: 'owner', teamId: 'team', conversationId: '10000000000000001',
    issuer: 'issuer', subject: 'subject', validUntil: new Date(Date.now() + 60000) };
  const profile = { ...row, displayName: 'Chad Two-Step' };
  const db = {
    goalMcpTeam: { findUnique: async () => ({ id: 'team' }) },
    goalMcpMember: { findMany: async () => [] },
    goal: { groupBy: async () => [{ mcpAssigneeId: null, _count: { _all: 2 } }] },
  } as never;
  const preview = async (profiles: typeof profile[]) => {
    const lookup = pinnedConversationLookup({ ...row, links: [row], profiles },
      async () => ({ ...row, displayName: 'Not an approved name' }));
    return previewTeamEnrollment(db, lookup, row.ownerId, row.teamId);
  };
  const expected = { conversationId: row.conversationId, membership: 'new', currentRole: null,
    assignedGoals: 0, workerGoals: 2, orchestratorGoals: 2 };
  expect(await preview([profile])).toEqual({ status: 'ready', agents: [{ ...expected, displayName: profile.displayName }] });
  for (const profiles of [[], [profile, profile], ...[
    { ownerId: 'other' }, { teamId: 'other' }, { conversationId: '10000000000000002' },
    { issuer: 'other' }, { subject: 'other' }, { validUntil: new Date(0) },
    { displayName: 'Example\u202e' }, { displayName: 'a'.repeat(81) },
  ].map(change => [{ ...profile, ...change }])]) {
    expect(await preview(profiles)).toEqual({ status: 'ready', agents: [expected] });
  }
});
