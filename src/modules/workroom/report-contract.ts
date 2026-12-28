import { z } from 'zod';

// Defense in depth only: reporters must sanitize before sending, and free text
// is private project data. It must never be mirrored into OMB or public logs.
const sensitive = /https?:\/\/|\b[^\s@]+@[^\s@]+\.[a-z]{2,}\b|\bbearer\s|-----BEGIN|\b(?:password|secret|token|cookie)\s*[:=]|[\u0000-\u001f\u007f]/i;
const explanation = z.string().trim().min(1).max(500).refine(
  value => !sensitive.test(value), 'Use sanitized single-line steps and descriptions',
);
const identifier = z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/);

const source = {
  eventId: z.string().uuid(),
  component: identifier,
  failureCode: identifier,
  affectedVersion: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.+-]{0,63}$/),
};

export const workroomReport = z.discriminatedUnion('kind', [
  z.strictObject({
    ...source,
    kind: z.literal('defect'),
    severity: z.enum(['low', 'medium', 'high']),
    steps: z.array(explanation).min(1).max(10),
    expected: explanation,
    actual: explanation,
    diagnostics: z.strictObject({
      surface: z.enum(['ui', 'mcp', 'worker', 'deploy']),
      impact: z.enum(['incorrect-result', 'unavailable', 'degraded']),
    }),
  }),
  z.strictObject({
    ...source,
    kind: z.literal('transient'),
    reason: z.enum(['timeout', 'rate-limited', 'dependency-unavailable']),
  }),
]);

export type WorkroomReport = z.infer<typeof workroomReport>;

// Used WITH the authenticated project ID in a unique index, never by itself.
export function defectKey(report: WorkroomReport): string | null {
  return report.kind === 'defect'
    ? JSON.stringify([report.component, report.failureCode])
    : null;
}
