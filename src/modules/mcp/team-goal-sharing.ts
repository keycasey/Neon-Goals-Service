import { Prisma, type PrismaClient } from '@prisma/client';

type Approval = Readonly<{
  action: 'share' | 'unshare';
  ownerId: string;
  teamId: string;
  goalId: string;
  expectedVersion: number;
  expectedUpdatedAt: Date;
  validUntil: Date;
}>;

const validId = (id: string) => typeof id === 'string' && id.length > 0 && id.trim() === id;
const millis = (date: Date) => date instanceof Date ? date.getTime() : NaN;

/** Internal only. Verify independent owner consent for every field; never echo request data. */
export function createTeamGoalSharing<Proof>(
  db: Pick<PrismaClient, '$transaction'>,
  verifyOwnerAuthorization: (proof: Proof) => Promise<Approval | null>,
) {
  return {
    async apply(proof: Proof): Promise<boolean> {
      let approval: Approval | null;
      try {
        approval = await verifyOwnerAuthorization(proof);
      } catch {
        throw new Error('Goal sharing verification unavailable');
      }
      if (!approval) return false;
      const { action, ownerId, teamId, goalId, expectedVersion, expectedUpdatedAt, validUntil } = approval;
      const timestamp = millis(expectedUpdatedAt);
      const deadline = millis(validUntil);
      if ((action !== 'share' && action !== 'unshare')
        || ![ownerId, teamId, goalId].every(validId)
        || !Number.isInteger(expectedVersion) || expectedVersion < 0 || expectedVersion >= 2147483647
        || !Number.isFinite(timestamp) || !(deadline > Date.now())) return false;

      try {
        return await db.$transaction(async tx => {
          const team = await tx.goalMcpTeam.findUnique({
            where: { id_ownerId: { id: teamId, ownerId } }, select: { id: true },
          });
          if (!team || deadline <= Date.now()) return false;
          const { count } = await tx.goal.updateMany({
            where: {
              id: goalId,
              userId: ownerId,
              mcpSharingVersion: expectedVersion,
              updatedAt: new Date(timestamp),
              ...(action === 'share' ? { mcpTeamId: null, mcpAssigneeId: null } : { mcpTeamId: teamId }),
            },
            data: {
              mcpTeamId: action === 'share' ? teamId : null,
              mcpAssigneeId: null,
              mcpSharingVersion: { increment: 1 },
            },
          });
          if (deadline <= Date.now()) throw new ApprovalExpired();
          return count === 1;
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      } catch (error) {
        if (error instanceof ApprovalExpired
          || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034')) return false;
        throw error;
      }
    },
  };
}

class ApprovalExpired extends Error {}
