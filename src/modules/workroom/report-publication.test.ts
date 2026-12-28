import { expect, test } from 'bun:test';
import { planWorkroomReport, type WorkroomReportBinding } from './report-publication';

const binding = {
  mode: 'public-synthetic-smoke', repositoryId: '1234567',
  releaseCommit: 'a'.repeat(40), check: 'public-sample-render', reporterAlias: 'workroom-release-smoke',
} as const;
const defect = {
  kind: 'defect', eventId: '15100d76-6233-4a44-a6da-7cf1ef2a9500',
  component: 'workroom.sample', failureCode: 'sample-placeholder-rendered',
  affectedVersion: 'privateVersionMarker', severity: 'low',
  steps: ['privateStepMarker @everyone'], expected: 'privateExpectedMarker', actual: 'privateActualMarker',
  diagnostics: { surface: 'ui', impact: 'incorrect-result' },
};

test('a public draft uses only the approved template and release binding, never report text', () => {
  const draft = planWorkroomReport(defect, binding, false);
  expect(draft.route).toBe('github-draft');
  expect(JSON.stringify(draft)).not.toMatch(/private\w+Marker|everyone|15100d76/);
  expect(JSON.stringify(draft)).toContain(binding.releaseCommit);
  expect(JSON.stringify(draft)).toContain(binding.reporterAlias);
  const later = planWorkroomReport({ ...defect, eventId: '5fe76f03-b9bb-4617-b89f-50dc6a88527e' },
    { ...binding, releaseCommit: 'b'.repeat(40) }, false);
  if (draft.route !== 'github-draft' || later.route !== 'github-draft') throw new Error('Missing approved draft');
  expect(later.dedupeKey).toBe(draft.dedupeKey);
  expect(later.body).not.toEqual(draft.body);
});

test('unknown, malformed and confidential reports yield no public issue content', () => {
  for (const [input, host, sensitive] of [
    [defect, { mode: 'private-agent' }, false],
    [defect, binding, true],
    [{ ...defect, failureCode: 'unknown-failure' }, binding, false],
    [{ ...defect, severity: 'high' }, binding, false],
    [{ ...defect, steps: ['https://example.invalid/private'] }, binding, false],
    [{ ...defect, reporterAlias: 'spoof' }, binding, false],
    [defect, { ...binding, repositoryId: 'owner/repo' }, false],
  ] as [unknown, WorkroomReportBinding, boolean][]) {
    const decision = planWorkroomReport(input, host, sensitive);
    expect(decision.route).toBe('private-review');
    expect(Object.keys(decision).sort()).toEqual(['reason', 'route']);
  }
});

test('transient observations do not produce a GitHub draft', () => {
  const transient = { kind: 'transient', eventId: defect.eventId, reason: 'timeout',
    component: defect.component, failureCode: 'timeout', affectedVersion: '1.2.3' };
  expect(planWorkroomReport(transient, binding, false)).toEqual({ route: 'transient', reason: 'timeout' });
  expect(planWorkroomReport(transient, binding, true).route).toBe('private-review');
});
