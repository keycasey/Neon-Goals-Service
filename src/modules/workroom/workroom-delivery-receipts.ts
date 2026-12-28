import { Prisma, type PrismaClient } from '@prisma/client';
import type { eligibleSyntheticIssue } from './github-maintenance-eligibility';

type AdmittedIssue = NonNullable<ReturnType<typeof eligibleSyntheticIssue>>;
export type ReceiptDb = Pick<PrismaClient, 'workroomDeliveryReceipt'>;
export type VerifiedBinding = Readonly<{
  projectId: string;
  taskId: string;
  ombInstance: string;
  boardId: string;
  publisherId: string;
  assigneeId: string;
}>;

const MAX_ATTEMPTS = 3;
const RETRY_WINDOW_MS = 15 * 60_000;

// Internal only: caller must provide the admitted issue and an operator-pinned,
// live-verified OMB binding. Neither issue text nor caller JSON supplies this.
export async function reserveWorkroomDelivery(
  db: ReceiptDb, issue: AdmittedIssue, binding: VerifiedBinding,
) {
  if (!Number.isInteger(issue.issueNumber) || issue.issueNumber < 1 || issue.issueNumber > 2147483647
    || Object.values(binding).some(value => !value.trim())) return { disposition: 'review' } as const;
  const { projectId, taskId, ...omb } = binding;
  const repositoryId = String(issue.repositoryId);
  const exactBinding = { taskId, repositoryId, issueNumber: issue.issueNumber, ...omb };
  const allowedTask = {
    projectId, issueNumber: issue.issueNumber,
    project: { repositoryId, owner: { isDemo: false } },
  };
  try {
    await db.workroomDeliveryReceipt.create({ data: {
      claimKey: issue.claimKey, repositoryId, issueNumber: issue.issueNumber, ...omb,
      task: { connect: { id: taskId, ...allowedTask } },
    } });
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError)) throw error;
    if (error.code === 'P2025' || error.code === 'P2018') return { disposition: 'review' } as const;
    if (error.code !== 'P2002') throw error;
  }

  const where = { claimKey: issue.claimKey, ...exactBinding, task: allowedTask };
  const selected = { opaqueRef: true, ombThreadId: true, attempts: true } as const;
  const existing = await db.workroomDeliveryReceipt.findFirst({ where, select: selected });
  if (!existing) return { disposition: 'review' } as const;
  if (existing.ombThreadId) return { disposition: 'accepted', threadId: existing.ombThreadId } as const;

  // A crashed sender can retry the same opaque key within the budget. Calls
  // that overlap may both try OMB; idempotency must be enforced there.
  const attempt = await db.workroomDeliveryReceipt.updateMany({
    where: { ...where, ombThreadId: null, attempts: { lt: MAX_ATTEMPTS },
      receivedAt: { gt: new Date(Date.now() - RETRY_WINDOW_MS) } },
    data: { attempts: { increment: 1 } },
  });
  if (attempt.count !== 1) {
    const settled = await db.workroomDeliveryReceipt.findFirst({ where, select: selected });
    return settled?.ombThreadId ? { disposition: 'accepted', threadId: settled.ombThreadId } as const
      : { disposition: 'review' } as const;
  }

  return { disposition: 'publish', command: {
    board_id: omb.boardId, title: 'Synthetic maintenance verification',
    body: `Reference: ${existing.opaqueRef}`, task: true, for: omb.assigneeId,
    idempotency_key: `workroom-${existing.opaqueRef}`,
  } } as const;
}

// Adapter must obtain receipt from the pinned OMB issuer and authenticated
// publisher. This is evidence of OMB acceptance, not a worker wake receipt.
export async function recordWorkroomOmbReceipt(
  db: ReceiptDb, claimKey: string,
  receipt: Readonly<{ idempotencyKey: string; instance: string; boardId: string; publisherId: string; threadId: string }>,
): Promise<boolean> {
  if (!/^workroom-[0-9a-f-]{36}$/.test(receipt.idempotencyKey)
    || !receipt.threadId.trim()) return false;
  const { idempotencyKey, instance, threadId, ...omb } = receipt;
  const where = { claimKey, opaqueRef: idempotencyKey.slice(9), ombInstance: instance, ...omb, attempts: { gt: 0 } };
  const result = await db.workroomDeliveryReceipt.updateMany({
    where: { ...where, ombThreadId: null },
    data: { ombThreadId: threadId },
  });
  return result.count === 1 || !!await db.workroomDeliveryReceipt.findFirst({ where: { ...where, ombThreadId: threadId }, select: { claimKey: true } });
}
