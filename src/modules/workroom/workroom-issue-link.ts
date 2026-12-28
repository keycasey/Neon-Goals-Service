import type { PrismaClient } from '@prisma/client';

export type IssueLinkDb = Pick<PrismaClient, '$transaction'>;
export type IssueTaskBinding = Readonly<{ projectId: string; taskId: string }>;

export function readWorkroomSubmissionRef(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object' || !('issue' in payload)) return;
  const issue = payload.issue;
  if (!issue || typeof issue !== 'object' || !('body' in issue) || typeof issue.body !== 'string') return;
  const markers = issue.body.match(/^<!-- workroom-submission:.* -->$/gm);
  if (markers?.length !== 1) return;
  return /^<!-- workroom-submission:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}) -->$/.exec(markers[0])?.[1];
}

// Caller must authenticate the create response or signed webhook first.
// The marker is only a lookup reference, never authority or executable text.
export async function linkWorkroomIssueNumber(
  db: IssueLinkDb, binding: IssueTaskBinding, repositoryId: string, opaqueRef: string, issueNumber: number,
): Promise<boolean> {
  if (!Number.isInteger(issueNumber) || issueNumber < 1 || issueNumber > 2147483647) return false;
  const conflict = new Error('Workroom issue link conflict');
  try {
    return await db.$transaction(async tx => {
      const task = {
        id: binding.taskId, projectId: binding.projectId,
        project: { repositoryId, owner: { isDemo: false } },
      };
      const linked = await tx.workroomIssueSubmission.updateMany({
        where: { opaqueRef, repositoryId, taskId: binding.taskId, task, OR: [{ issueNumber: null }, { issueNumber }] },
        data: { issueNumber },
      });
      if (!linked.count) return false;
      const updated = await tx.workroomTask.updateMany({
        where: { ...task, OR: [{ issueNumber: null }, { issueNumber }] }, data: { issueNumber },
      });
      if (!updated.count) throw conflict;
      return true;
    });
  } catch (error) {
    if (error === conflict) return false;
    throw error;
  }
}
