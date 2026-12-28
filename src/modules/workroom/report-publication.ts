import { workroomReport } from './report-contract';

// The adapter must supply these from a trusted, pinned smoke-check binding,
// not model text, a Discord message, or fields on a GitHub issue.
export type WorkroomReportBinding =
  | Readonly<{ mode: 'private-agent' }>
  | Readonly<{
      mode: 'public-synthetic-smoke';
      repositoryId: string;
      releaseCommit: string;
      check: 'public-sample-render';
      reporterAlias: 'workroom-release-smoke';
    }>;

export type WorkroomReportDecision =
  | Readonly<{ route: 'private-review'; reason: 'confidential' | 'invalid' | 'unmapped' }>
  | Readonly<{ route: 'transient'; reason: 'timeout' | 'rate-limited' | 'dependency-unavailable' }>
  | Readonly<{
      route: 'github-draft';
      repositoryId: string;
      dedupeKey: string;
      title: string;
      body: string;
    }>;

const template = Object.freeze({
  component: 'workroom.sample',
  failureCode: 'sample-placeholder-rendered',
  title: 'Workroom public sample card renders a placeholder',
  steps: [
    'Open Workroom using the synthetic demo account for the affected release.',
    'Open the public sample board and inspect the sample project card.',
  ],
  expected: 'The card renders the bundled sample project title.',
  actual: 'The card renders the static placeholder instead of the bundled sample title.',
});

export function planWorkroomReport(
  input: unknown,
  binding: WorkroomReportBinding,
  requiresPrivateReview: boolean,
): WorkroomReportDecision {
  // A safety or confidentiality signal takes precedence over all report kinds.
  if (requiresPrivateReview || binding.mode === 'private-agent') {
    return { route: 'private-review', reason: 'confidential' };
  }
  const parsed = workroomReport.safeParse(input);
  if (!parsed.success) return { route: 'private-review', reason: 'invalid' };

  const report = parsed.data;
  if (report.kind === 'transient') return { route: 'transient', reason: report.reason };
  if (
    binding.check !== 'public-sample-render'
    || binding.reporterAlias !== 'workroom-release-smoke'
    || !/^[1-9]\d{0,19}$/.test(binding.repositoryId)
    || !/^[0-9a-f]{40}$/.test(binding.releaseCommit)
    || report.component !== template.component
    || report.failureCode !== template.failureCode
    || report.diagnostics.surface !== 'ui'
    || report.diagnostics.impact !== 'incorrect-result'
    || report.severity !== 'low'
  ) return { route: 'private-review', reason: 'unmapped' };

  const dedupeKey = 'workroom-public-sample-placeholder-v1';
  return {
    route: 'github-draft',
    repositoryId: binding.repositoryId,
    dedupeKey,
    title: template.title,
    body: [
      `<!-- workroom-defect:${dedupeKey} -->`,
      `Affected release: \`${binding.releaseCommit}\``,
      'Severity: low',
      'Reporter: workroom-release-smoke (synthetic check)',
      'Diagnostic: public demo UI / incorrect result',
      '',
      '### Reproduction',
      ...template.steps.map((step, index) => `${index + 1}. ${step}`),
      '',
      `Expected: ${template.expected}`,
      '',
      `Observed: ${template.actual}`,
    ].join('\n'),
  };
}
