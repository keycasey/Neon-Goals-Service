import { expect, mock, test } from 'bun:test';
import { preflightSyntheticGithubClosure } from './workroom-github-closure-preflight';

function fixture() {
  const now = Date.now();
  const target = { projectId: 'project', repositoryId: '1234', issueNumber: 17 };
  const release = { commit: 'a'.repeat(40), artifact: 'sha256:' + 'b'.repeat(64) };
  const assignedFixer = { issuer: 'host', subject: 'fixer' };
  const assignedVerifier = { issuer: 'host', subject: 'verifier' };
  const environment = 'synthetic-production';
  const deploymentId = 'deploy-fixture';
  const ref = '9f50f0ae-c3a1-4f68-aeb2-273ca9b2ac78';
  const evidence = { target, assignedFixer, assignedVerifier, environment,
    fix: { ...target, ...release, principal: assignedFixer, runId: 'fix-run', regressionRunId: 'ci', regressionStatus: 'passed', testedAt: now - 4000 },
    deployment: { ...target, ...release, deploymentId, environment, authorized: true, status: 'healthy', deployedAt: now - 3000 },
    verification: { ...target, ...release, deploymentId, principal: assignedVerifier, runId: 'verify-run', result: 'passed', observedAt: now - 2000 },
    live: { ...release, deploymentId, environment, observedAt: now - 1000, healthy: true },
  } as const;
  const slug = 'fixture/example';
  const issue = {
    number: 17, state: 'open', html_url: 'https://github.com/fixture/example/issues/17',
    body: '<!-- workroom-submission:' + ref + ' -->',
    user: { type: 'Bot', id: 800 },
  };
  const findFirst = mock(async (_: unknown) => ({ opaqueRef: ref }));
  const options = {
    db: { workroomIssueSubmission: { findFirst } } as never, taskId: 'task',
    repositorySlug: slug, reporterBotId: 800, loadInstallationBearer: async () => 'ghs_' + 'a'.repeat(32),
  };
  const read = (replacement: unknown = issue) => mock(async (url: string, init: RequestInit) => {
    expect(init.method).toBe('GET');
    expect(init.redirect).toBe('error');
    if (url === 'https://api.github.com/repos/' + slug) return Response.json({ id: 1234, full_name: slug, archived: false });
    expect(url).toBe('https://api.github.com/repos/' + slug + '/issues/17');
    return Response.json(replacement);
  });
  return { evidence, issue, options, read, findFirst };
}

test('read-only preflight accepts only the still-open issue for the exact authenticated submission', async () => {
  const f = fixture();
  const fetcher = f.read();
  expect(await preflightSyntheticGithubClosure(f.evidence, f.options, fetcher as unknown as typeof fetch)).toEqual({
    disposition: 'ready-for-authorized-closure-review', repositoryId: '1234', issueNumber: 17, deploymentId: 'deploy-fixture',
  });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(f.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
    repositoryId: '1234', issueNumber: 17, taskId: 'task',
    task: expect.objectContaining({ projectId: 'project' }),
  }) }));
});

test('closed issues, PRs, edited references, and another author are not eligible', async () => {
  const f = fixture();
  for (const candidate of [
    { ...f.issue, state: 'closed' }, { ...f.issue, pull_request: {} },
    { ...f.issue, body: 'unrelated text' }, { ...f.issue, user: { type: 'Bot', id: 801 } },
  ]) {
    const fetcher = f.read(candidate);
    expect(await preflightSyntheticGithubClosure(f.evidence, f.options, fetcher as unknown as typeof fetch)).toEqual({ disposition: 'review' });
  }
});

test('failed independent verification makes no GitHub reads', async () => {
  const f = fixture();
  const fetcher = f.read();
  expect(await preflightSyntheticGithubClosure({ ...f.evidence, verification: undefined }, f.options,
    fetcher as unknown as typeof fetch)).toEqual({ disposition: 'hold', reason: 'independent-verification' });
  expect(fetcher).not.toHaveBeenCalled();
  expect(f.findFirst).not.toHaveBeenCalled();
});
