import type { PrismaClient } from '@prisma/client';
import type { WorkroomMcpBinding, WorkroomMcpPort } from './workroom-agent-mcp';
import { workroomMcpPrincipal } from './workroom-agent-mcp-sql';

type ClaimItem = NonNullable<Awaited<ReturnType<WorkroomMcpPort['claim']>>>;
type ClaimIdentity = Readonly<{ grantId: string; deliveryRef: string; claimVersion: string | null; threadId: string }>;
type PinnedOmbRoute = Readonly<{ instance: string; boardId: string; publisherId: string; assigneeId: string }>;

// Internal preflight only. The host supplies the OMB pin from trusted policy,
// never the MCP request. This lookup cannot hold authorization across OMB I/O.
export async function resolveWorkroomClaimTarget(
  db: Pick<PrismaClient, '$queryRaw'>,
  binding: WorkroomMcpBinding,
  input: { taskId: string; expectedRevision: string },
  route: PinnedOmbRoute,
): Promise<(ClaimIdentity & { item: ClaimItem }) | null> {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(input.expectedRevision)) return null;
  if ([route.instance, route.boardId, route.publisherId, route.assigneeId].some(id => !id.trim())) return null;

  const rows = await db.$queryRaw<(ClaimItem & ClaimIdentity)[]>`
    SELECT r."ombThreadId" AS "threadId", r."opaqueRef" AS "deliveryRef", g.id AS "grantId", g."ownerClaimVersion" AS "claimVersion", t.id, t."projectId", t.title, t.state,
      t.revision, t."assigneeGrantId" AS "assigneeId"
    FROM "WorkroomProject" p
    JOIN "User" u ON u.id = p."ownerId" AND NOT u."isDemo"
    JOIN "WorkroomAgentGrant" g ON g."projectId" = p.id
    JOIN "WorkroomTask" t ON t."projectId" = p.id
    JOIN "WorkroomDeliveryReceipt" r ON r."taskId" = t.id
      AND r."repositoryId" = p."repositoryId" AND r."issueNumber" = t."issueNumber"
    WHERE p.id = ${binding.projectId}
      AND ${workroomMcpPrincipal(binding)}
      AND g."canReadTasks" AND (g."canClaimTasks" OR
        (${binding.discordConversationId !== undefined} AND
          g."ownerClaimExpiresAt" > (statement_timestamp() AT TIME ZONE 'UTC')))
      AND g."revokedAt" IS NULL
      AND g."expiresAt" > (statement_timestamp() AT TIME ZONE 'UTC')
      AND t.id = ${input.taskId} AND t.revision = ${input.expectedRevision}::uuid
      AND t.state IN ('pending', 'in_progress')
      AND (t."assigneeGrantId" IS NULL OR t."assigneeGrantId" = g.id)
      AND r."ombInstance" = ${route.instance} AND r."boardId" = ${route.boardId}
      AND r."publisherId" = ${route.publisherId} AND r."assigneeId" = ${route.assigneeId}
      AND r."attempts" > 0 AND btrim(r."ombThreadId") <> ''
    LIMIT 2
  `;
  if (rows.length !== 1) return null;
  const { threadId, grantId, deliveryRef, claimVersion, ...item } = rows[0];
  return { threadId, grantId, deliveryRef, claimVersion, item };
}
