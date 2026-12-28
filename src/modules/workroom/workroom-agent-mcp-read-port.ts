import { Prisma, type PrismaClient } from '@prisma/client';
import type { WorkroomMcpBinding, WorkroomMcpPort } from './workroom-agent-mcp';
import { workroomMcpPrincipal } from './workroom-agent-mcp-sql';

type ListResult = Awaited<ReturnType<WorkroomMcpPort['list']>>;
type Detail = NonNullable<Awaited<ReturnType<WorkroomMcpPort['get']>>>;

// Expose only the opaque Workroom grant ID, not an OMB or Discord identity.
const projectTask = Prisma.sql`t.id, t."projectId", t.title, t.state, t.revision, t."assigneeGrantId" AS "assigneeId"`;

// Discovery and writes share eligibility. Only mutations lock the selected grants.
// Repository projects require coordinated lease transfer, never a local reassignment.
function eligibleRecipients(binding: WorkroomMcpBinding, operation: 'assign' | 'handoff') {
  return Prisma.sql`
    FROM "WorkroomProject" p
    JOIN "User" u ON u.id = p."ownerId" AND NOT u."isDemo"
    JOIN "WorkroomAgentGrant" g ON g."projectId" = p.id
    JOIN "WorkroomAgentGrant" target ON target."projectId" = p.id
    WHERE p.id = ${binding.projectId} AND ${workroomMcpPrincipal(binding)}
      AND p."repositoryId" IS NULL
      AND ${operation === 'assign' ? Prisma.sql`g."canAssignTasks"` : Prisma.sql`g."canHandoffOwnTasks" AND target.id <> g.id AND target."canUpdateTasks"`}
      AND g."canReadTasks" AND g."revokedAt" IS NULL
      AND g."expiresAt" > (statement_timestamp() AT TIME ZONE 'UTC')
      AND target."canBeAssignedTasks" AND target."canReadTasks" AND target."revokedAt" IS NULL
      AND target."expiresAt" > (statement_timestamp() AT TIME ZONE 'UTC')
  `;
}

const unlinkedTask = Prisma.sql`t."issueNumber" IS NULL
  AND NOT EXISTS (SELECT 1 FROM "WorkroomDeliveryReceipt" r WHERE r."taskId" = t.id)
  AND NOT EXISTS (SELECT 1 FROM "WorkroomIssueSubmission" s WHERE s."taskId" = t.id)`;

// Discovery is advisory. Both mutations repeat this predicate under the owner lock.
function transferable(operation: 'assign' | 'handoff', taskId: string, revision: string) {
  return Prisma.sql`t."projectId" = authorized.project_id AND t.id = ${taskId}
    AND t.revision = ${revision}::uuid
    AND ${operation === 'assign' ? Prisma.sql`t.state = 'pending'`
      : Prisma.sql`t."assigneeGrantId" = authorized.caller_id AND t.state IN ('pending', 'in_progress', 'blocked')`}
    AND ${unlinkedTask}
    AND t."assigneeGrantId" IS DISTINCT FROM authorized.grant_id
    AND workroom_allocation_fits(authorized.owner_id, authorized.grant_id, t.points, t.id)`;
}

export function createWorkroomMcpReadPort(db: Pick<PrismaClient, '$queryRaw'>): WorkroomMcpPort {
  // Bind only a host-verified principal. Authorization is evaluated in the
  // same statement as the task projection, never via a cached discovery check.
  function scope(binding: WorkroomMcpBinding) {
    return Prisma.sql`
      FROM "WorkroomProject" p
      JOIN "User" u ON u.id = p."ownerId" AND NOT u."isDemo"
      JOIN "WorkroomAgentGrant" g ON g."projectId" = p.id
        AND ${workroomMcpPrincipal(binding)}
        AND g."canReadTasks" AND g."revokedAt" IS NULL
        AND g."expiresAt" > (statement_timestamp() AT TIME ZONE 'UTC')
    `;
  }
  return {
    async list(binding, { limit }) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('Invalid Workroom limit');
      const [row] = await db.$queryRaw<{ items: ListResult }[]>`
        SELECT COALESCE((
          SELECT jsonb_agg(items ORDER BY items.id)
          FROM (
            SELECT ${projectTask} FROM "WorkroomTask" t
            WHERE t."projectId" = p.id ORDER BY t.id LIMIT ${limit}
          ) items
        ), '[]'::jsonb) AS items
        ${scope(binding)}
        WHERE p.id = ${binding.projectId}
      `;
      if (!row) throw new Error('Workroom task read not authorized');
      return row.items;
    },
    async get(binding, { taskId }) {
      const [row] = await db.$queryRaw<Detail[]>`
        SELECT ${projectTask}, t.acceptance
        ${scope(binding)}
        JOIN "WorkroomTask" t ON t."projectId" = p.id AND t.id = ${taskId}
        WHERE p.id = ${binding.projectId}
      `;
      return row ?? null;
    },
    // Do not expose or delegate writes from the read port.
    async claim() { return null; },
    async update() { return null; },
    async assign() { return null; },
  };
}

const taskRevision = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

type UpdatedItem = NonNullable<Awaited<ReturnType<WorkroomMcpPort['update']>>>;

// Only the host composes this port with verified conversation admission.
export function createWorkroomMcpTaskPort(db: Pick<PrismaClient, '$queryRaw'>): WorkroomMcpPort {
  return {
    ...createWorkroomMcpReadPort(db),
    async update(binding, { taskId, expectedRevision, state }) {
      // Do not broaden the existing advance permission to arbitrary states.
      if (state !== 'in_progress' || !taskRevision.test(expectedRevision)) return null;
      // Serialize with grant revocation and owner changes. PostgreSQL rechecks
      // the pending state and revision if another writer wins the task row.
      // Read permission is required because RETURNING discloses task fields.
      const [row] = await db.$queryRaw<UpdatedItem[]>`
        WITH authorized_project AS MATERIALIZED (
          SELECT p.id, g.id AS grant_id
          FROM "WorkroomProject" p
          JOIN "User" u ON u.id = p."ownerId" AND NOT u."isDemo"
          JOIN "WorkroomAgentGrant" g ON g."projectId" = p.id
          JOIN "WorkroomAgentGrant" target ON target."projectId" = p.id
          WHERE p.id = ${binding.projectId}
            AND ${workroomMcpPrincipal(binding)}
            AND g."canUpdateTasks" AND g."canReadTasks" AND g."revokedAt" IS NULL
            AND g."expiresAt" > (statement_timestamp() AT TIME ZONE 'UTC')
          FOR SHARE OF p, u, g
        )
        UPDATE "WorkroomTask" t SET state = 'in_progress'
        FROM authorized_project authorized
        WHERE t."projectId" = authorized.id AND t.id = ${taskId}
          AND (t."assigneeGrantId" IS NULL OR t."assigneeGrantId" = authorized.grant_id)
          AND t.state = 'pending' AND t.revision = ${expectedRevision}::uuid
        RETURNING ${projectTask}
      `;
      return row ?? null;
    },
    async recipients(binding, operation, item) {
      if (item) {
        if (!taskRevision.test(item.expectedRevision)) return [];
        return db.$queryRaw<{projectId: string; assigneeId: string}[]>`
          WITH authorized AS MATERIALIZED (
            SELECT p.id AS project_id, u.id AS owner_id, target.id AS grant_id, g.id AS caller_id
            ${eligibleRecipients(binding, operation)}
          )
          SELECT authorized.project_id AS "projectId", authorized.grant_id AS "assigneeId"
          FROM authorized JOIN "WorkroomTask" t ON ${transferable(operation, item.taskId, item.expectedRevision)}
          ORDER BY authorized.grant_id
        `;
      }
      return db.$queryRaw<{projectId: string; assigneeId: string}[]>`
        SELECT p.id AS "projectId", target.id AS "assigneeId"
        ${eligibleRecipients(binding, operation)}
        ORDER BY target.id
      `;
    },
    async receipt(binding, { taskId, expectedRevision }, acknowledge) {
      if (!taskRevision.test(expectedRevision)) return null;
      const access = Prisma.sql`
        FROM "WorkroomTask" t
        JOIN "WorkroomProject" p ON p.id = t."projectId"
        JOIN "User" u ON u.id = p."ownerId" AND NOT u."isDemo"
        JOIN "WorkroomAgentGrant" g ON g."projectId" = p.id
        JOIN "WorkroomHandoff" r ON r."taskId" = t.id
          AND r.revision = COALESCE(t."assignmentRevision", t.revision)
          AND r."toGrantId" = t."assigneeGrantId"
        WHERE p.id = ${binding.projectId} AND ${workroomMcpPrincipal(binding)}
          AND g."canReadTasks" AND g."revokedAt" IS NULL
          AND g."expiresAt" > (statement_timestamp() AT TIME ZONE 'UTC')
          AND t.id = ${taskId} AND t.revision = ${expectedRevision}::uuid`;
      const [row] = acknowledge ? await db.$queryRaw<unknown[]>`
        WITH admitted AS MATERIALIZED (
          SELECT r.revision ${access}
            AND t."assigneeGrantId" = g.id AND r."toGrantId" = g.id
            AND g."canBeAssignedTasks" AND g."canUpdateTasks"
          FOR SHARE OF g, t, u, p
        )
        UPDATE "WorkroomHandoff" h SET "pickedUpAt" = COALESCE(h."pickedUpAt", statement_timestamp() AT TIME ZONE 'UTC')
        FROM admitted a WHERE a.revision = h.revision
        RETURNING h."taskId", ${expectedRevision}::uuid AS revision, h.note, true AS acknowledged
      ` : await db.$queryRaw<unknown[]>`
        SELECT r."taskId", t.revision, r.note, r."pickedUpAt" IS NOT NULL AS acknowledged
        ${access} AND ((r."fromGrantId" = g.id AND g."canHandoffOwnTasks")
          OR (r."toGrantId" = g.id AND g."canBeAssignedTasks" AND g."canUpdateTasks"))
      `;
      return row ?? null;
    },
    async handoff(binding, { taskId, expectedRevision, assigneeId, note }) {
      if (!taskRevision.test(expectedRevision) || !note.trim() || note.length > 2000) return null;
      const [row] = await db.$queryRaw<UpdatedItem[]>`
        WITH authorized_target AS MATERIALIZED (
          SELECT p.id AS project_id, u.id AS owner_id, target.id AS grant_id, g.id AS caller_id
          ${eligibleRecipients(binding, 'handoff')} AND target.id = ${assigneeId}
          FOR UPDATE OF u FOR SHARE OF p, g, target
        ), moved AS (
        UPDATE "WorkroomTask" t SET "assigneeGrantId" = authorized.grant_id
        FROM authorized_target authorized
        WHERE ${transferable('handoff', taskId, expectedRevision)}
        RETURNING ${projectTask}, authorized.caller_id
        ), receipt AS (
          INSERT INTO "WorkroomHandoff" (revision, "taskId", "fromGrantId", "toGrantId", note)
          SELECT revision, id, caller_id, "assigneeId", ${note} FROM moved
          RETURNING revision
        )
        SELECT m.id, m."projectId", m.title, m.state, m.revision, m."assigneeId"
        FROM moved m JOIN receipt USING (revision)
      `;
      return row ?? null;
    },
    async assign(binding, { taskId, expectedRevision, assigneeId }) {
      if (!taskRevision.test(expectedRevision)) return null;
      const [row] = await db.$queryRaw<UpdatedItem[]>`
        WITH authorized_target AS MATERIALIZED (
          SELECT p.id AS project_id, u.id AS owner_id, target.id AS grant_id
          ${eligibleRecipients(binding, 'assign')} AND target.id = ${assigneeId}
          FOR UPDATE OF u FOR SHARE OF p, g, target
        )
        UPDATE "WorkroomTask" t SET "assigneeGrantId" = authorized.grant_id
        FROM authorized_target authorized
        WHERE ${transferable('assign', taskId, expectedRevision)}
        RETURNING ${projectTask}
      `;
      return row ?? null;
    },
  };
}
