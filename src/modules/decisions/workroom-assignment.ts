import { Prisma, PrismaClient } from '@prisma/client';

// Internal owner command only. Never take the owner or membership check from a tool argument.
// The trusted roster must check eligibility in this transaction, not infer it from capacity.
type Eligible = (tx: Prisma.TransactionClient, userId: string, workerId: string) => Promise<boolean>;
type Assignment = { itemId: string; expectedVersion: number; workerId: string | null };

export async function assignWorkroomItem(
  db: PrismaClient, ownerId: string, input: Assignment, eligible: Eligible,
) {
  return applyAssignment(db, ownerId, input, async (tx, _, workerId) =>
    workerId === null || await eligible(tx, ownerId, workerId) === true);
}

type Current = () => boolean | Promise<boolean>;

// Bound each broker round trip, especially while holding the owner lock.
// An unavailable identity provider must never count as continued permission.
async function confirmed(current: Current): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), 1000);
    });
    return (await Promise.race([current(), timeout])) === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

type Item = { goalId: string; assignedWorkerId: string | null };
type Authorize = (tx: Prisma.TransactionClient, item: Item, workerId: string | null) => Promise<boolean>;

async function applyAssignment(
  db: PrismaClient, ownerId: string, input: Assignment, authorize: Authorize,
  current: Current = () => true,
  recipient?: Link | null,
) {
  const { itemId, expectedVersion, workerId } = input;
  if (!ownerId || !itemId || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || expectedVersion >= 2147483647 ||
      (workerId !== null && (typeof workerId !== 'string' || !workerId.trim()))) return null;

  return db.$transaction(async tx => {
    // Serialize competing allocations across this owner's goals, including workers
    // with the default capacity and consequently no capacity row to lock.
    const owners = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "User"
      WHERE id = ${ownerId} AND "isDemo" = false FOR UPDATE`;
    if (!owners.length) return null;
    const where = { id: itemId, goal: { userId: ownerId }, assignmentVersion: expectedVersion };
    const item = await tx.decisionWorkItem.findFirst({ where });
    if (!item || item.status === 'completed' || item.assignedWorkerId === workerId) return null;
    if (!await authorize(tx, item, workerId)) return null;
    // Only the team command supplies a verified roster entry. Record it under
    // the owner lock before counting existing project allocations. Every denial
    // after this point must roll back a newly inserted link.
    if (recipient) {
      if (recipient.workerId !== workerId) return null;
      const { issuer, subject } = recipient;
      await tx.workroomWorkerLink.createMany({
        data: [{ ownerId, workerId, issuer, subject }], skipDuplicates: true,
      });
      if (!await tx.workroomWorkerLink.findFirst({ where: { ownerId, workerId, issuer, subject } })) {
        throw new AssignmentRejected();
      }
    }
    if (workerId !== null) {
      const [budget] = await tx.$queryRaw<{ fits: boolean }[]>`
        SELECT workroom_allocation_fits(${ownerId}, ${workerId}, ${item.points}::int, NULL) AS fits`;
      if (!budget?.fits) {
        if (recipient) throw new AssignmentRejected();
        return null;
      }
    }
    if (await current() !== true) throw new AssignmentRejected();
    const result = await tx.decisionWorkItem.updateMany({
      where: { ...where, goalId: item.goalId, points: item.points, assignedWorkerId: item.assignedWorkerId, status: { not: 'completed' } },
      data: { assignedWorkerId: workerId, assignmentVersion: { increment: 1 } },
    });
    if (await current() !== true || (recipient && result.count !== 1)) throw new AssignmentRejected();
    return result.count === 1 ? { itemId, workerId, assignmentVersion: expectedVersion + 1 } : null;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}

class AssignmentRejected extends Error {}

type Link = Readonly<{ workerId: string; issuer: string; subject: string; enrollmentVersion: number }>;

// Host-only capability. current() checks the pinned run, mapping and separate
// Workroom assignment permission. No request field can supply this capability.
type AssignmentHost = Readonly<{
  ownerId: string; teamId: string; grantId: string; actor: Link;
  target: Link | null; current: Current;
}>;

export async function assignTeamWorkroomItem(db: PrismaClient, host: AssignmentHost, input: Assignment) {
  const { ownerId, teamId, grantId, actor, target, current } = host;
  const valid = (link: Link) => link && [link.workerId, link.issuer, link.subject]
    .every(value => typeof value === 'string' && value.length > 0 && value.trim() === value)
    && Number.isSafeInteger(link.enrollmentVersion) && link.enrollmentVersion >= 0;
  if (!ownerId || !teamId || !grantId || !valid(actor) || !await confirmed(current) ||
      (input.workerId === null ? target !== null : !valid(target) || target.workerId !== input.workerId)) return null;
  let expiry = 0;
  try {
    return await applyAssignment(db, ownerId, input, async (tx, item, workerId) => {
      const [access] = await tx.$queryRaw<{
        id: string; role: string; expiresAt: Date; mcpAssigneeId: string | null;
      }[]>`SELECT m.id, m.role, g."expiresAt", goal."mcpAssigneeId"
        FROM "GoalMcpGrant" g JOIN "GoalMcpMember" m ON m.id = g."memberId"
        JOIN "GoalMcpTeam" t ON t.id = m."teamId"
        JOIN "Goal" goal ON goal."mcpTeamId" = t.id AND goal."userId" = t."ownerId"
        WHERE g.id = ${grantId} AND t.id = ${teamId} AND t."ownerId" = ${ownerId}
          AND goal.id = ${item.goalId} AND m.issuer = ${actor.issuer} AND m.subject = ${actor.subject}
          AND m."enrollmentVersion" = ${actor.enrollmentVersion}
          AND g."membershipVersion" = m."enrollmentVersion"
          AND g."revokedAt" IS NULL AND m."revokedAt" IS NULL AND g."expiresAt" > clock_timestamp()
          AND 'goals:write' = ANY(g.scopes) FOR SHARE OF g, m, goal`;
      if (!access) return false;
      expiry = access.expiresAt.getTime();
      const knownActor = await tx.workroomWorkerLink.findFirst({ where: {
        ownerId, OR: [{ workerId: actor.workerId }, { issuer: actor.issuer, subject: actor.subject }],
      } });
      if (knownActor && (knownActor.workerId !== actor.workerId || knownActor.issuer !== actor.issuer
        || knownActor.subject !== actor.subject)) return false;
      if (access.role !== 'orchestrator') {
        if (access.role !== 'worker' || (access.mcpAssigneeId !== null && access.mcpAssigneeId !== access.id)) return false;
        if (workerId === null) return item.assignedWorkerId === actor.workerId;
        if (item.assignedWorkerId !== null || workerId !== actor.workerId) return false;
      }
      if (workerId === null) return true;
      const [member] = await tx.$queryRaw<{ id: string; role: string }[]>`SELECT id, role FROM "GoalMcpMember"
        WHERE "teamId" = ${teamId} AND issuer = ${target.issuer} AND subject = ${target.subject}
          AND "enrollmentVersion" = ${target.enrollmentVersion} AND "revokedAt" IS NULL FOR SHARE`;
      return !!member && (member.id === access.id) === (workerId === actor.workerId)
        && (member.role === 'orchestrator' || access.mcpAssigneeId === null || access.mcpAssigneeId === member.id);
    }, async () => await confirmed(current) && Date.now() < expiry, target);
  } catch (error) {
    if (error instanceof AssignmentRejected) return null;
    throw error;
  }
}
