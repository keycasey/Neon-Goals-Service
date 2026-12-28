import { z } from 'zod';
import { admitSyntheticGithubRequest, type RawGithubRequest } from './github-webhook-auth';
import { linkWorkroomIssueNumber, type IssueLinkDb } from './workroom-issue-link';
import { recordSyntheticWake, type SyntheticWake } from './workroom-synthetic-wake';
import type { SyntheticMaintenanceBinding } from './github-maintenance-eligibility';
import { recordWorkroomOmbReceipt, reserveWorkroomDelivery, type ReceiptDb, type VerifiedBinding } from './workroom-delivery-receipts';

type PublishCommand = Extract<Awaited<ReturnType<typeof reserveWorkroomDelivery>>, { disposition: 'publish' }>['command'];
export type Publisher = Readonly<{
  // Trusted adapter: authenticate the pinned instance and publisher before
  // calling start_thread. "instance" is transport identity, not a body field
  // asserted by a remote or model-controlled caller.
  startThread(command: PublishCommand, signal: AbortSignal): Promise<{ instance: string; result: unknown }>;
}>;

const principal = z.object({ id: z.string().min(1) });
const startThreadResult = z.object({
  thread: z.object({
    id: z.string().min(1), board_id: z.string(), kind: z.literal('task'), created_by: principal,
    task: z.object({ owner: principal, for: principal }),
  }),
  message: z.object({
    board_id: z.string(), thread_id: z.string(), author: principal, body: z.string(),
    deleted: z.literal(false), reply_to: z.null(),
  }),
});

const PUBLISH_DEADLINE_MS = 2500;

// Internal transport composition. It does not listen on HTTP, place secrets
// in tools, claim work, wake agents, or close issues.
export async function dispatchSyntheticGithubRequest(
  request: RawGithubRequest,
  deps: Readonly<{ secret: string; github: SyntheticMaintenanceBinding; omb: VerifiedBinding; db: ReceiptDb & IssueLinkDb; publisher: Publisher; allowPrelinkedFixture?: true; syntheticWake?: SyntheticWake }>,
) {
  const admitted = await admitSyntheticGithubRequest(request, deps.secret, deps.github);
  if (admitted.disposition !== 'eligible') return { disposition: admitted.disposition };
  if (admitted.submissionRef) {
    if (!await linkWorkroomIssueNumber(deps.db, deps.omb, String(admitted.issue.repositoryId),
      admitted.submissionRef, admitted.issue.issueNumber)) return { disposition: 'review' } as const;
  } else if (!deps.allowPrelinkedFixture) {
    return { disposition: 'review' } as const;
  }
  const acceptedResult = async (threadId: string) => {
    if (!deps.syntheticWake) return { disposition: 'accepted', threadId } as const;
    const wake = await recordSyntheticWake(deps.db, admitted.issue.claimKey, threadId, deps.omb, deps.syntheticWake);
    return wake.disposition === 'admitted' ? { disposition: 'accepted', threadId, wakeRunId: wake.runId } as const
      : { disposition: 'review' } as const;
  };
  const reservation = await reserveWorkroomDelivery(deps.db, admitted.issue, deps.omb);
  if (reservation.disposition === 'accepted') return acceptedResult(reservation.threadId);
  if (reservation.disposition !== 'publish') return reservation;

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('OMB publish deadline exceeded'));
    }, PUBLISH_DEADLINE_MS);
  });

  let published: Awaited<ReturnType<Publisher['startThread']>>;
  try {
    published = await Promise.race([deps.publisher.startThread(reservation.command, controller.signal), deadline]);
  } catch {
    // The remote side may already have written; never generate a new key.
    return { disposition: 'retry' } as const;
  } finally {
    clearTimeout(timer);
  }

  const result = startThreadResult.safeParse(published.result);
  if (published.instance !== deps.omb.ombInstance || !result.success) return { disposition: 'review' } as const;
  const { thread, message } = result.data;
  if (thread.board_id !== deps.omb.boardId || message.board_id !== deps.omb.boardId
    || thread.created_by.id !== deps.omb.publisherId || thread.task.owner.id !== deps.omb.publisherId
    || message.author.id !== deps.omb.publisherId || thread.task.for.id !== deps.omb.assigneeId
    || message.thread_id !== thread.id || message.body !== reservation.command.body) {
    return { disposition: 'review' } as const;
  }

  const accepted = await recordWorkroomOmbReceipt(deps.db, admitted.issue.claimKey, {
    idempotencyKey: reservation.command.idempotency_key,
    instance: published.instance, boardId: thread.board_id,
    publisherId: message.author.id, threadId: thread.id,
  });
  return accepted ? acceptedResult(thread.id) : { disposition: 'review' } as const;
}
