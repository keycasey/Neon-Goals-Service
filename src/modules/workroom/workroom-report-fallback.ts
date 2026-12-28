import { z } from 'zod';
import { planWorkroomReport, type WorkroomReportBinding } from './report-publication';
import { workroomReport } from './report-contract';

type PrivateNotice = Readonly<{
  inboxId: string;
  ownerPrincipal: string;
  idempotencyKey: string;
  title: 'Workroom report requires private review';
  reference: string;
  reason: 'private-review' | 'publication-unconfirmed';
}>;

type PrivateDelivery = Readonly<{
  // Exact owner-only route and stable reference are resolved by the trusted
  // reporting host, independently from Workroom storage. Never infer a
  // destination from the agent, report text, current channel or OMB board.
  inboxId: string;
  ownerPrincipal: string;
  reviewRef: string;
  send: (notice: PrivateNotice, signal: AbortSignal) => Promise<unknown>;
}>;

type PublisherResult = Readonly<{ disposition: 'linked'; issueNumber: number }>
  | Readonly<{ disposition: 'review' | 'unavailable' | 'private-review' | 'transient' }>;

const delivered = z.object({
  status: z.literal('delivered'), inboxId: z.string(), ownerPrincipal: z.string(),
  idempotencyKey: z.string(), receiptId: z.string().min(1).max(160).regex(/^[A-Za-z0-9_-]+$/),
});
const identifier = z.string().min(1).max(160).regex(/^[A-Za-z0-9_-]+$/).refine(value => value === value.trim());

async function privatelyNotify(route: PrivateDelivery, reason: PrivateNotice['reason']) {
  if (!identifier.safeParse(route.inboxId).success || !identifier.safeParse(route.ownerPrincipal).success
    || !z.string().uuid().safeParse(route.reviewRef).success) return { disposition: 'review-unconfirmed' } as const;
  const idempotencyKey = 'workroom-private-review-' + route.reviewRef;
  const notice = {
    inboxId: route.inboxId, ownerPrincipal: route.ownerPrincipal, idempotencyKey,
    title: 'Workroom report requires private review', reference: route.reviewRef, reason,
  } as const;
  try {
    const receipt = delivered.safeParse(await route.send(notice, AbortSignal.timeout(3000)));
    if (!receipt.success || receipt.data.inboxId !== route.inboxId
      || receipt.data.ownerPrincipal !== route.ownerPrincipal || receipt.data.idempotencyKey !== idempotencyKey) {
      return { disposition: 'review-unconfirmed' } as const;
    }
    return { disposition: 'private-review-delivered', receiptId: receipt.data.receiptId } as const;
  } catch {
    return { disposition: 'review-unconfirmed' } as const;
  }
}

// Host-side reporting composition only. No automatic repair or wake is
// authorized by this path. The independent private sender is required to
// enforce recipient privacy and idempotency; a queued send is not delivery.
export async function routeWorkroomReport(
  input: unknown, binding: WorkroomReportBinding, confidential: boolean,
  deps: Readonly<{ privateOwner: PrivateDelivery; publishSynthetic: () => Promise<PublisherResult> }>,
) {
  if (!confidential) {
    const parsed = workroomReport.safeParse(input);
    if (parsed.success && parsed.data.kind === 'transient') return { disposition: 'transient' } as const;
  }
  const plan = planWorkroomReport(input, binding, confidential);
  if (plan.route !== 'github-draft') return privatelyNotify(deps.privateOwner, 'private-review');
  try {
    const result = await deps.publishSynthetic();
    if (result.disposition === 'linked') return result;
  } catch {
    // A public write may have succeeded before storage or network failed.
    // Do not issue a second GitHub create from the fallback.
  }
  return privatelyNotify(deps.privateOwner, 'publication-unconfirmed');
}
