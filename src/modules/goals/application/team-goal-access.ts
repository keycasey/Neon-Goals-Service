import type { GoalMcpRole, Prisma } from '@prisma/client';

/** Produced only from authenticated, server-side membership. */
export type TeamGoalAccess = {
  userId: string;
  teamId: string;
  memberId: string;
  role: GoalMcpRole;
  readOwnerGoals?: true;
};

export type GoalActor = string | TeamGoalAccess;

/** Team visibility is not permission to mutate a visible row. */
export function goalReadScope(actor: GoalActor): Prisma.GoalWhereInput {
  if (typeof actor === 'string') return { userId: actor };
  if (!actor.readOwnerGoals) return { userId: actor.userId, mcpTeamId: actor.teamId };
  return { userId: actor.userId, OR: [
    { mcpTeamId: actor.teamId },
    { mcpTeamId: null, mcpAssigneeId: null, mcpSharingVersion: 0 },
  ] };
}

export function goalWriteScope(actor: GoalActor): Prisma.GoalWhereInput {
  if (typeof actor === 'string') return { userId: actor };
  return {
    userId: actor.userId,
    mcpTeamId: actor.teamId,
    ...(actor.role === 'worker' && {
      OR: [{ mcpAssigneeId: null }, { mcpAssigneeId: actor.memberId }],
    }),
  };
}
