import { z } from 'zod';
import type { ReceiptDb } from './workroom-delivery-receipts';

type GatewayObserver = Readonly<{
  // Trusted transport attests this corresponds to the same pinned Gateway.
  wakeRoute: string;
  // Host-only reader. A generic hook admission ID is not guaranteed to
  // identify the underlying agent.wait run. An adapter needs a verified
  // identity link or a terminal receipt from the original hook request;
  // it must not replay a wake to manufacture a terminal result.
  // No model, issue content or agent report can supply trusted results.
  waitForRun: (params: { runId: string; timeoutMs: number }, signal: AbortSignal) => Promise<unknown>;
}>;

const resultSchema = z.object({
  runId: z.string(), status: z.enum(['ok', 'error', 'timeout', 'pending']),
  startedAt: z.number().int().positive().optional(), endedAt: z.number().int().positive().optional(),
  providerStarted: z.boolean().optional(),
});

// One read of the already admitted run; the caller can resume on a trusted
// terminal event or for bounded recovery. Never starts or replays a run.
export async function observeSyntheticWake(db: ReceiptDb, claimKey: string, observer: GatewayObserver) {
  const initial = await db.workroomDeliveryReceipt.findUnique({
    where: { claimKey },
    select: { wakeRoute: true, wakeRunId: true, wakeAttemptedAt: true, wakeOutcome: true,
      wakeEndedAt: true, wakeProviderStarted: true },
  });
  if (!initial?.wakeRunId || !initial.wakeAttemptedAt || initial.wakeRoute !== observer.wakeRoute) {
    return { disposition: 'review' } as const;
  }
  const evidence = (row: { wakeOutcome: string | null; wakeEndedAt: Date | null; wakeProviderStarted: boolean | null }) =>
    row.wakeOutcome && row.wakeEndedAt ? {
      disposition: 'terminal' as const, runId: initial.wakeRunId,
      status: row.wakeOutcome, endedAt: row.wakeEndedAt, providerStarted: row.wakeProviderStarted,
    } : null;
  const stored = evidence(initial);
  if (stored) return stored;

  let raw: unknown;
  try {
    raw = await observer.waitForRun({ runId: initial.wakeRunId, timeoutMs: 3000 }, AbortSignal.timeout(4000));
  } catch {
    return { disposition: 'unavailable' } as const;
  }
  const observed = resultSchema.safeParse(raw);
  if (!observed.success || observed.data.runId !== initial.wakeRunId) return { disposition: 'review' } as const;
  const { status, startedAt, endedAt, providerStarted } = observed.data;
  if (status === 'pending' || (status === 'timeout' && !endedAt)) return { disposition: 'pending' } as const;
  if (!endedAt || endedAt < initial.wakeAttemptedAt.getTime() - 5000
    || endedAt > Date.now() + 5000 || (startedAt !== undefined && startedAt > endedAt)) {
    return { disposition: 'review' } as const;
  }

  const where = { claimKey, wakeRoute: observer.wakeRoute, wakeRunId: initial.wakeRunId };
  const data = { wakeOutcome: status, wakeEndedAt: new Date(endedAt), wakeProviderStarted: providerStarted ?? null };
  const saved = await db.workroomDeliveryReceipt.updateMany({ where: { ...where, wakeOutcome: null }, data });
  if (saved.count === 1) return evidence(data)!;
  const settled = await db.workroomDeliveryReceipt.findFirst({
    where: { ...where, ...data }, select: { wakeOutcome: true, wakeEndedAt: true, wakeProviderStarted: true },
  });
  return (settled && evidence(settled)) ?? { disposition: 'review' } as const;
}
