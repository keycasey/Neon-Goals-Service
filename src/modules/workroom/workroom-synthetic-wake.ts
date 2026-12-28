import { z } from 'zod';
import type { ReceiptDb, VerifiedBinding } from './workroom-delivery-receipts';

// This fixture cannot request scopes, tools, Discord identity, caller chosen
// sessions or an actual maintenance operation through the generic hook.
export const SYNTHETIC_PROOF_AGENT = 'workroom-synthetic-verifier';
export type SyntheticWake = Readonly<{
  route: string;
  admit: (reference: string, signal: AbortSignal) => Promise<{ runId: string }>;
}>;

const uuid = z.string().uuid();
const admission = z.object({ ok: z.literal(true), runId: z.string().min(1).max(160).regex(/^[A-Za-z0-9_-]+$/) });
export function createSyntheticOpenClawWake(options: Readonly<{
  origin: string;
  loadHookBearer: (signal: AbortSignal) => Promise<string>;
}>, fetcher: typeof fetch = fetch): SyntheticWake {
  const url = new URL(options.origin);
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid pinned OpenClaw hook origin');
  }
  const route = url.origin + '/hooks/agent';
  return {
    route,
    async admit(reference, signal) {
      if (!uuid.safeParse(reference).success) throw new Error('Invalid Workroom wake reference');
      const token = await options.loadHookBearer(signal);
      if (!token || !/^[A-Za-z0-9_-]{32,512}$/.test(token)) throw new Error('Missing protected hook credential');
      const response = await fetcher(route, {
        method: 'POST', redirect: 'error', signal,
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'Idempotency-Key': 'workroom-proof-' + reference },
        body: JSON.stringify({
          agentId: SYNTHETIC_PROOF_AGENT, name: 'Workroom synthetic wake proof', sessionMode: 'isolated',
          deliver: false, waitForCompletion: false,
          message: `Synthetic wake proof. Reference: ${reference}. Reply WORKROOM_WAKE_PROBE_OK. Do not use tools or perform any other action.`,
        }),
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new Error('OpenClaw did not acknowledge admission');
      }
      const result = admission.safeParse(await response.json());
      if (!result.success) throw new Error('Missing OpenClaw run receipt');
      return { runId: result.data.runId };
    },
  };
}

export async function recordSyntheticWake(
  db: ReceiptDb, claimKey: string, threadId: string, binding: VerifiedBinding, wake: SyntheticWake,
) {
  const { projectId, ...exact } = binding;
  const where = { claimKey, ombThreadId: threadId, ...exact, task: { projectId, project: { owner: { isDemo: false } } } };
  const select = { opaqueRef: true, wakeRoute: true, wakeRunId: true } as const;
  const current = await db.workroomDeliveryReceipt.findFirst({ where, select });
  if (!current) return { disposition: 'review' } as const;
  if (current.wakeRunId && current.wakeRoute === wake.route) return { disposition: 'admitted', runId: current.wakeRunId } as const;

  // A lost response must never create a second run after an OpenClaw restart
  // resets its in-memory replay cache. Review instead of reissuing a wake.
  const claim = await db.workroomDeliveryReceipt.updateMany({
    where: { ...where, wakeAttemptedAt: null, wakeRunId: null, wakeRoute: null },
    data: { wakeAttemptedAt: new Date(), wakeRoute: wake.route },
  });
  if (!claim.count) {
    const settled = await db.workroomDeliveryReceipt.findFirst({ where, select });
    return settled?.wakeRunId && settled.wakeRoute === wake.route
      ? { disposition: 'admitted', runId: settled.wakeRunId } as const
      : { disposition: 'review' } as const;
  }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const abort = new AbortController();
  const limit = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => { abort.abort(); reject(new Error('OpenClaw admission deadline exceeded')); }, 2500);
  });
  try {
    const { runId } = await Promise.race([wake.admit(current.opaqueRef, abort.signal), limit]);
    if (!admission.safeParse({ ok: true, runId }).success) return { disposition: 'review' } as const;
    const result = await db.workroomDeliveryReceipt.updateMany({
      where: { ...where, wakeRoute: wake.route, wakeRunId: null },
      data: { wakeRunId: runId },
    });
    return result.count === 1 ? { disposition: 'admitted', runId } as const : { disposition: 'review' } as const;
  } catch {
    return { disposition: 'review' } as const;
  } finally {
    clearTimeout(timeout);
  }
}
