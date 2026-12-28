import { Prisma, type PrismaClient } from '@prisma/client';
import type { WorkroomMcpBinding, WorkroomMcpPort } from './workroom-agent-mcp';
import { workroomMcpPrincipal } from './workroom-agent-mcp-sql';

type ListResult = Awaited<ReturnType<WorkroomMcpPort['list']>>;
type Detail = NonNullable<Awaited<ReturnType<WorkroomMcpPort['get']>>>;

// Expose only the opaque Workroom grant ID, not an OMB or Discord identity.
const projectTask = Prisma.sql`t.id, t."projectId", t.title, t.state, t.revision, t."assigneeGrantId" AS "assigneeId"`;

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
          SELECT p.id
          FROM "WorkroomProject" p
          JOIN "User" u ON u.id = p."ownerId" AND NOT u."isDemo"
          JOIN "WorkroomAgentGrant" g ON g."projectId" = p.id
          WHERE p.id = ${binding.projectId}
            AND ${workroomMcpPrincipal(binding)}
            AND g."canUpdateTasks" AND g."canReadTasks" AND g."revokedAt" IS NULL
            AND g."expiresAt" > (statement_timestamp() AT TIME ZONE 'UTC')
          FOR SHARE OF p, u, g
        )
        UPDATE "WorkroomTask" t SET state = 'in_progress'
        FROM authorized_project authorized
        WHERE t."projectId" = authorized.id AND t.id = ${taskId}
          AND t.state = 'pending' AND t.revision = ${expectedRevision}::uuid
        RETURNING ${projectTask}
      `;
      return row ?? null;
    },
    async assign(binding, { taskId, expectedRevision, assigneeId }) {
      if (!taskRevision.test(expectedRevision)) return null;
      const [row] = await db.$queryRaw<UpdatedItem[]>`
        WITH authorized_target AS MATERIALIZED (
          SELECT p.id AS project_id, target.id AS grant_id
          FROM "WorkroomProject" p
          JOIN "User" u ON u.id = p."ownerId" AND NOT u."isDemo"
          JOIN "WorkroomAgentGrant" g ON g."projectId" = p.id
          JOIN "WorkroomAgentGrant" target ON target."projectId" = p.id
          WHERE p.id = ${binding.projectId}
            AND ${workroomMcpPrincipal(binding)}
            AND g."canAssignTasks" AND g."canReadTasks" AND g."revokedAt" IS NULL
            AND g."expiresAt" > (statement_timestamp() AT TIME ZONE 'UTC')
            AND target.id = ${assigneeId} AND target."canBeAssignedTasks" AND target."canReadTasks"
            AND target."revokedAt" IS NULL
            AND target."expiresAt" > (statement_timestamp() AT TIME ZONE 'UTC')
          FOR SHARE OF p, u, g, target
        )
        UPDATE "WorkroomTask" t SET "assigneeGrantId" = authorized.grant_id
        FROM authorized_target authorized
        WHERE t."projectId" = authorized.project_id AND t.id = ${taskId}
          AND t.state = 'pending' AND t.revision = ${expectedRevision}::uuid
          AND t."assigneeGrantId" IS DISTINCT FROM authorized.grant_id
        RETURNING ${projectTask}
      `;
      return row ?? null;
    },
  };
}
