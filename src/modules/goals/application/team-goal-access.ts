import type { GoalMcpRole, Prisma } from '@prisma/client';

/** Produced only from authenticated, server-side membership. */
export type TeamGoalAccess = {
  userId: string;
  teamId: string;
  memberId: string;
  role: GoalMcpRole;
};

export type GoalActor = string | TeamGoalAccess;

export function goalScope(actor: GoalActor): Prisma.GoalWhereInput {
  if (typeof actor === 'string') return { userId: actor };
  return {
    userId: actor.userId,
    mcpTeamId: actor.teamId,
    ...(actor.role === 'worker' && {
      OR: [{ mcpAssigneeId: null }, { mcpAssigneeId: actor.memberId }],
    }),
  };
}
