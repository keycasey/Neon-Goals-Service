import { describe, expect, it } from 'bun:test';
import { defectKey, workroomReport } from './report-contract';

const defect = {
  kind: 'defect', eventId: '15100d76-6233-4a44-a6da-7cf1ef2a9500',
  component: 'workroom.filters', failureCode: 'filter-resets',
  affectedVersion: '1.2.3', severity: 'low',
  steps: ['Open the sample board', 'Select the unresolved filter'],
  expected: 'Only open checks are visible', actual: 'The complete list is visible',
  diagnostics: { surface: 'ui', impact: 'incorrect-result' },
};

describe('Workroom report contract', () => {
  it('uses a stable within-project key across retry IDs, wording and versions', () => {
    const before = workroomReport.parse(defect);
    const after = workroomReport.parse({
      ...defect, eventId: '5fe76f03-b9bb-4617-b89f-50dc6a88527e',
      affectedVersion: '1.2.4', actual: 'All checks still appear',
    });
    expect(defectKey(before)).toEqual(defectKey(after));
  });

  it('rejects spoofed actor metadata, raw diagnostics and obvious sensitive values', () => {
    expect(workroomReport.safeParse({ ...defect, agentId: 'owner' }).success).toBe(false);
    expect(workroomReport.safeParse({
      ...defect, diagnostics: { ...defect.diagnostics, rawLog: 'private' },
    }).success).toBe(false);
    for (const actual of ['Bearer fake-example', 'https://example.invalid/private', 'user@example.invalid', 'token: example']) {
      expect(workroomReport.safeParse({ ...defect, actual }).success).toBe(false);
    }
  });

  it('does not assign transient observations a defect key', () => {
    expect(defectKey(workroomReport.parse({
      kind: 'transient', eventId: defect.eventId, component: defect.component,
      failureCode: 'network-timeout', affectedVersion: '1.2.3', reason: 'timeout',
    }))).toBeNull();
  });
});
