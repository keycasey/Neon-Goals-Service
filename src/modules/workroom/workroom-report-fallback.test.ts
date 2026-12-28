import { expect, mock, test } from 'bun:test';
import { routeWorkroomReport } from './workroom-report-fallback';

const binding = { mode: 'public-synthetic-smoke', repositoryId: '1234', releaseCommit: 'a'.repeat(40),
  check: 'public-sample-render', reporterAlias: 'workroom-release-smoke' } as const;
const report = {
  kind: 'defect', eventId: '15100d76-6233-4a44-a6da-7cf1ef2a9500',
  component: 'workroom.sample', failureCode: 'sample-placeholder-rendered',
  affectedVersion: '1.2.3', severity: 'low',
  steps: ['Private project details'], expected: 'Private expected', actual: 'Private actual',
  diagnostics: { surface: 'ui', impact: 'incorrect-result' },
};
const owner = { inboxId: 'owner-only-inbox', ownerPrincipal: 'authorized-owner',
  reviewRef: '4b6c9905-2848-4c31-86ac-c7e55b03eb5d' };
type Notice = Parameters<Parameters<typeof routeWorkroomReport>[3]['privateOwner']['send']>[0];
const match = (n: Notice) => ({
  status: 'delivered', inboxId: n.inboxId, ownerPrincipal: n.ownerPrincipal,
  idempotencyKey: n.idempotencyKey, receiptId: 'fixture-delivery',
});

test('a confidential report bypasses GitHub and sends no private contents to the owner transport', async () => {
  const publishSynthetic = mock(async () => ({ disposition: 'linked', issueNumber: 1 } as const));
  const send = mock(async (n: Notice) => match(n));
  const result = await routeWorkroomReport(report, binding, true, { privateOwner: { ...owner, send }, publishSynthetic });
  expect(result).toEqual({ disposition: 'private-review-delivered', receiptId: 'fixture-delivery' });
  expect(publishSynthetic).not.toHaveBeenCalled();
  expect(send.mock.calls[0][0]).toEqual({
    ...{ inboxId: owner.inboxId, ownerPrincipal: owner.ownerPrincipal },
    title: 'Workroom report requires private review', reference: owner.reviewRef,
    idempotencyKey: 'workroom-private-review-' + owner.reviewRef, reason: 'private-review',
  });
});

test('storage failure falls back independently with a stable key and no second GitHub publish', async () => {
  const publishSynthetic = mock(async () => { throw new Error('private database endpoint'); });
  const send = mock(async (n: Notice) => match(n));
  const deps = { privateOwner: { ...owner, send }, publishSynthetic };
  expect(await routeWorkroomReport(report, binding, false, deps)).toEqual({
    disposition: 'private-review-delivered', receiptId: 'fixture-delivery',
  });
  expect(publishSynthetic).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0].reason).toBe('publication-unconfirmed');
  expect(JSON.stringify(send.mock.calls[0][0])).not.toContain('database');
  expect(send.mock.calls[0][0].idempotencyKey).toBe('workroom-private-review-' + owner.reviewRef);
});

test('normal transient input neither publishes nor alerts; queued and misrouted sends are unconfirmed', async () => {
  const publishSynthetic = mock(async () => ({ disposition: 'unavailable' } as const));
  const send = mock(async (n: Notice) => match(n));
  const transient = { kind: 'transient', reason: 'timeout', eventId: report.eventId,
    component: report.component, failureCode: 'timeout', affectedVersion: report.affectedVersion };
  expect(await routeWorkroomReport(transient, { mode: 'private-agent' }, false, {
    privateOwner: { ...owner, send }, publishSynthetic,
  })).toEqual({ disposition: 'transient' });
  expect(publishSynthetic).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  for (const response of [{ status: 'queued' }, { inboxId: 'another-inbox' }, { ownerPrincipal: 'another-owner' }]) {
    expect(await routeWorkroomReport(report, binding, true, {
      privateOwner: { ...owner, send: async n => ({ ...match(n), ...response }) }, publishSynthetic,
    })).toEqual({ disposition: 'review-unconfirmed' });
  }
});
