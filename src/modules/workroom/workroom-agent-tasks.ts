import type { PrismaClient } from '@prisma/client';

// Internal contract only. The future adapter must derive issuer and subject
// from verified conversation admission, never headers/body or a display name.
type AdmittedPrincipal = Readonly<{ issuer: string; subject: string }>;

export async function advanceWorkroomTask(
  db: Pick<PrismaClient, 'workroomTask'>,
  principal: AdmittedPrincipal,
  projectId: string,
  taskId: string,
): Promise<boolean> {
  if (!principal.issuer || !principal.subject || !projectId || !taskId) return false;

  // Keep grant lookup, project ownership boundary and transition in one SQL
  // statement. This slice cannot mark verification complete or close issues.
  const result = await db.workroomTask.updateMany({
    where: {
      id: taskId, projectId, state: 'pending',
      project: {
        owner: { isDemo: false },
        agentGrants: { some: {
          issuer: principal.issuer, subject: principal.subject,
          canUpdateTasks: true, revokedAt: null, expiresAt: { gt: new Date() },
        } },
      },
    },
    data: { state: 'in_progress' },
  });
  return result.count === 1;
}
