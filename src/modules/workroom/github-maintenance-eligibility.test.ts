import { expect, test } from 'bun:test';
import { eligibleSyntheticIssue } from './github-maintenance-eligibility';

const binding = { installationId: 12, repositoryId: 34, reporterBotId: 56 };
const bot = { id: 56, type: 'Bot' };
const issue = { id: 78, number: 3, user: bot };
const payload = {
  action: 'opened', installation: { id: 12 }, repository: { id: 34 }, sender: bot, issue,
};

test('an admitted opened issue yields only opaque identifiers and a stable claim key', () => {
  const first = eligibleSyntheticIssue('issues', payload, binding);
  const retry = eligibleSyntheticIssue('issues', {
    ...payload, issue: { ...issue, title: 'Untrusted title', body: 'Untrusted body', labels: ['untrusted'] },
  }, binding);
  expect(first).toEqual({ kind: 'synthetic-issue-opened', repositoryId: 34, issueNumber: 3, claimKey: 'github:34:issue:78:opened' });
  expect(retry).toEqual(first);
});

test('wrong repo, install, bot, issue author, action and event type cannot start this path', () => {
  for (const candidate of [
    { ...payload, action: 'reopened' },
    { ...payload, installation: { id: 13 } },
    { ...payload, repository: { id: 35 } },
    { ...payload, sender: { id: 57, type: 'Bot' } },
    { ...payload, sender: { id: 56, type: 'User' } },
    { ...payload, issue: { ...issue, user: { id: 57, type: 'Bot' } } },
    { ...payload, issue: { ...issue, number: 0 } },
  ]) expect(eligibleSyntheticIssue('issues', candidate, binding)).toBeNull();
  expect(eligibleSyntheticIssue('issue_comment', payload, binding)).toBeNull();
});
