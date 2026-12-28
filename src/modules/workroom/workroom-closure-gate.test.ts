import { expect, test } from 'bun:test';
import { evaluateWorkroomClosure } from './workroom-closure-gate';

const now = 3_000_000;
const target = { projectId: 'fixture-project', repositoryId: '1234', issueNumber: 17 };
const release = { commit: 'a'.repeat(40), artifact: 'sha256:' + 'b'.repeat(64) };
const environment = 'fixture-production';
const assignedFixer = { issuer: 'host', subject: 'fixer' };
const assignedVerifier = { issuer: 'host', subject: 'independent-verifier' };
const complete = {
  target, environment, assignedFixer, assignedVerifier,
  fix: { ...target, ...release, principal: assignedFixer, runId: 'fix-run', regressionRunId: 'ci-42',
    regressionStatus: 'passed', testedAt: now - 20_000 },
  deployment: { ...target, ...release, deploymentId: 'deploy-42', environment, authorized: true,
    status: 'healthy', deployedAt: now - 15_000 },
  verification: { ...target, ...release, principal: assignedVerifier, runId: 'verify-run',
    deploymentId: 'deploy-42', result: 'passed', observedAt: now - 5000 },
  live: { ...release, deploymentId: 'deploy-42', environment, observedAt: now - 200, healthy: true },
} as const;

test('closure is eligible only for an independently verified release still serving the authorized environment', () => {
  expect(evaluateWorkroomClosure(complete, now)).toEqual({
    disposition: 'eligible', repositoryId: '1234', issueNumber: 17, deploymentId: 'deploy-42',
  });
});

test('admission, fix-only, cross-project receipts, and rejected deployments do not authorize closure', () => {
  expect(evaluateWorkroomClosure({ ...complete, fix: undefined }, now)).toEqual({ disposition: 'hold', reason: 'regression' });
  expect(evaluateWorkroomClosure({ ...complete, fix: { ...complete.fix, regressionStatus: 'failed' } }, now)).toEqual({ disposition: 'hold', reason: 'regression' });
  expect(evaluateWorkroomClosure({ ...complete, deployment: undefined }, now)).toEqual({ disposition: 'hold', reason: 'deployment' });
  expect(evaluateWorkroomClosure({ ...complete, verification: { ...complete.verification, issueNumber: 18 } }, now)).toEqual({ disposition: 'hold', reason: 'target' });
  for (const change of [{ authorized: false }, { status: 'rolled-back' }, { commit: '0'.repeat(40) }] as const) {
    expect(evaluateWorkroomClosure({ ...complete, deployment: { ...complete.deployment, ...change } }, now)).toEqual({ disposition: 'hold', reason: 'deployment' });
  }
});

test('rejects own verification, reused run, predeployment result and artifact mismatches', () => {
  const self = { ...complete, assignedVerifier: assignedFixer, verification: { ...complete.verification, principal: assignedFixer } };
  expect(evaluateWorkroomClosure(self, now)).toEqual({ disposition: 'hold', reason: 'independent-verification' });
  for (const change of [
    { runId: complete.fix.runId }, { observedAt: complete.deployment.deployedAt },
    { artifact: 'sha256:' + 'c'.repeat(64) }, { principal: { issuer: 'host', subject: 'unassigned' } },
  ]) expect(evaluateWorkroomClosure({ ...complete, verification: { ...complete.verification, ...change } }, now))
    .toEqual({ disposition: 'hold', reason: 'independent-verification' });
});

test('stale observation and rollback after verification block closure', () => {
  expect(evaluateWorkroomClosure(complete, now + 60_001)).toEqual({ disposition: 'hold', reason: 'live-release' });
  for (const change of [{ deploymentId: 'different' }, { healthy: false }, { observedAt: now + 1 }]) {
    expect(evaluateWorkroomClosure({ ...complete, live: { ...complete.live, ...change } }, now))
      .toEqual({ disposition: 'hold', reason: 'live-release' });
  }
});
