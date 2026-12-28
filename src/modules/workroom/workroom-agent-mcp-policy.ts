import { Prisma, type PrismaClient } from '@prisma/client';
import type { WorkroomMcpBinding, WorkroomMcpOperation } from './workroom-agent-mcp';

type RoutePolicy = WorkroomMcpBinding & Readonly<{
  conversationId: string;
  enabledOperations: readonly WorkroomMcpOperation[];
}>;

type Grant = Readonly<{
  canReadTasks: boolean;
  canClaimTasks: boolean;
  canUpdateTasks: boolean;
  canAssignTasks: boolean;
  canHandoffOwnTasks: boolean;
  canBeAssignedTasks: boolean;
}>;

// The mapping is trusted host policy, not a derived Discord/OMB identity.
// That policy must omit claim until its route has a bound lease broker.
export function createWorkroomMcpPolicyResolver(
  db: Pick<PrismaClient, '$queryRaw'>,
  readRoutePolicy: (conversationId: string) => Promise<RoutePolicy | undefined>,
) {
  return async (conversationId: string) => {
    const route = await readRoutePolicy(conversationId);
    if (!route || route.conversationId !== conversationId) return;
    const { issuer, subject, projectId } = route;
    const enabled = new Set(route.enabledOperations);
    const grant = await readCurrentGrant(db, Prisma.sql`
      p.id = ${projectId} AND g.issuer = ${issuer} AND g.subject = ${subject}`);
    if (!grant) return;
    return { conversationId, issuer, subject, projectId, operations: discover(grant, enabled) };
  };
}

async function readCurrentGrant(db: Pick<PrismaClient, '$queryRaw'>, scope: Prisma.Sql, allowOwnerClaim = false) {
  const [grant] = await db.$queryRaw<(Grant & WorkroomMcpBinding)[]>`
    SELECT g.issuer, g.subject, g."projectId", g."canReadTasks",
      (g."canClaimTasks" OR (${allowOwnerClaim} AND COALESCE(
        g."ownerClaimExpiresAt" > (statement_timestamp() AT TIME ZONE 'UTC'), false))) AS "canClaimTasks",
      g."canUpdateTasks", g."canAssignTasks", g."canHandoffOwnTasks", g."canBeAssignedTasks"
    FROM "WorkroomAgentGrant" g
    JOIN "WorkroomProject" p ON p.id = g."projectId"
    JOIN "User" u ON u.id = p."ownerId" AND NOT u."isDemo"
    WHERE ${scope}
      AND g."canReadTasks" AND g."revokedAt" IS NULL
      AND g."expiresAt" > (statement_timestamp() AT TIME ZONE 'UTC')
  `;
  return grant;
}

function discover(grant: Grant, enabled: ReadonlySet<WorkroomMcpOperation>) {
  const operations: WorkroomMcpOperation[] = ['list', 'get'];
  if (grant.canClaimTasks) operations.push('claim');
  if (grant.canUpdateTasks) operations.push('update');
  if (grant.canBeAssignedTasks && grant.canUpdateTasks) operations.push('pickup');
  if (grant.canHandoffOwnTasks || grant.canAssignTasks) operations.push('recipients');
  if (grant.canHandoffOwnTasks) operations.push('handoff');
  if (grant.canAssignTasks) operations.push('assign');
  return operations.filter(op => enabled.has(op));
}

// Host passes an issuer pinned to its admission source, not request data.
// The host allowlist remains independently required, including for reads.
export function createPersistedDiscordWorkroomMcpPolicyResolver(
  db: Pick<PrismaClient, '$queryRaw'>,
  issuer: string,
  readEnabledOperations: (conversationId: string) => Promise<readonly WorkroomMcpOperation[] | undefined>,
) {
  return async (conversationId: string) => {
    if (!/^[0-9]{17,20}$/.test(conversationId) || !/^\S{1,256}$/.test(issuer)) return;
    const enabled = await readEnabledOperations(conversationId);
    if (!enabled?.length) return;
    const grant = await readCurrentGrant(db, Prisma.sql`
      g.issuer = ${issuer} AND g."discordConversationId" = ${conversationId}`, true);
    if (!grant) return;
    return { conversationId, issuer, subject: grant.subject, projectId: grant.projectId, persistedDiscordBinding: true as const,
      operations: discover(grant, new Set(enabled)) };
  };
}
