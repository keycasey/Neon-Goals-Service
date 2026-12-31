import { Injectable } from '@nestjs/common';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { GoalApplicationService } from '../goals/application/goal-application.service';
import { editableGoalStatuses, publicGoalStatuses } from '../goals/application/goal-contract.types';
import { McpPrincipal } from './mcp-auth.guard';
import { WishlistService } from '../wishlist/wishlist.service';
import { TodosService } from '../todos/todos.service';

const id = z.string().min(1).max(200);
const dateTime = z.string().datetime({ offset: true });
const money = z
  .object({
    amountMinor: z.number().int().nonnegative(),
    currency: z.string().regex(/^[A-Z]{3}$/),
  })
  .strict();
const commonCreate = {
  title: z.string().min(1).max(200),
  description: z.string().max(5000).nullable().optional(),
  deadline: dateTime.nullable().optional(),
  parentGoalId: id.nullable().optional(),
  clientRequestId: id,
};

const itemCreateDetails = z.object({
  target: money,
  searchTerm: z.string().min(1).max(500).optional(),
  category: z.enum(['vehicle', 'vehicle_parts', 'technology', 'electronics', 'sporting_goods', 'clothing', 'apparel', 'pets', 'furniture', 'general']).optional(),
  preferences: z.record(z.string(), z.unknown()).optional(),
}).strict();
const financeCreateDetails = z.object({
  target: money,
  current: money.optional(),
  sourceLabel: z.string().max(200).optional(),
}).strict();
const actionCreateDetails = z.object({
  motivation: z.string().max(5000).nullable().optional(),
  tasks: z.array(z.object({
    title: z.string().min(1).max(500),
    completed: z.boolean().optional(),
  }).strict()).max(100).optional(),
}).strict();
const groupCreateDetails = z.object({
  icon: z.string().max(100).nullable().optional(),
  color: z.string().max(100).nullable().optional(),
  layout: z.enum(['grid', 'list', 'kanban']).optional(),
  progressType: z.enum(['average', 'sum', 'manual']).optional(),
  progress: z.number().min(0).max(100).optional(),
}).strict();

// MCP tool input schemas must have an object root. Keep the type/details
// relationship as a refinement instead of a root discriminated union so
// clients receive a useful JSON Schema rather than `{ properties: {} }`.
const createGoalSchema = z.object({
  ...commonCreate,
  type: z.enum(['item', 'finance', 'action', 'group']),
  details: z.union([
    itemCreateDetails,
    financeCreateDetails,
    actionCreateDetails,
    groupCreateDetails,
  ]),
}).strict().superRefine((value, context) => {
  const schema = {
    item: itemCreateDetails,
    finance: financeCreateDetails,
    action: actionCreateDetails,
    group: groupCreateDetails,
  }[value.type];
  const result = schema.safeParse(value.details);
  if (!result.success) {
    context.addIssue({
      code: 'custom',
      path: ['details'],
      message: `details do not match ${value.type} goal fields`,
    });
  }
});

const updateDetailsSchema = z.object({
  searchTerm: z.string().min(1).max(500).optional(),
  category: z.enum(['vehicle', 'vehicle_parts', 'technology', 'electronics', 'sporting_goods', 'clothing', 'apparel', 'pets', 'furniture', 'general']).optional(),
  preferences: z.record(z.string(), z.unknown()).nullable().optional(),
  target: money.optional(),
  current: money.optional(),
  sourceLabel: z.string().max(200).optional(),
  motivation: z.string().max(5000).nullable().optional(),
  icon: z.string().max(100).nullable().optional(),
  color: z.string().max(100).nullable().optional(),
  layout: z.enum(['grid', 'list', 'kanban']).optional(),
  progressType: z.enum(['average', 'sum', 'manual']).optional(),
  progress: z.number().min(0).max(100).optional(),
}).strict();

function toolResult(value: unknown) {
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, 'utf8') > 128 * 1024) {
    throw new Error('Tool response exceeds the 128 KiB MCP response limit');
  }
  return {
    content: [{ type: 'text' as const, text: serialized }],
    structuredContent: value as Record<string, unknown>,
  };
}

@Injectable()
export class McpServerFactory {
  constructor(
    private readonly goals: GoalApplicationService,
    private readonly wishlist: WishlistService,
    private readonly todos: TodosService,
  ) {}

  create(principal: McpPrincipal) {
    const server = new McpServer(
      { name: 'neon-goals', version: '1.0.0' },
      { maxToolInputElements: 500 },
    );
    const actor = principal.teamAccess ?? principal.userId;
    const canRead = principal.scopes.includes('goals:read') || principal.scopes.includes('goals:write');
    const canWrite = principal.scopes.includes('goals:write');

    if (canRead) {
      server.registerTool('list_goals', {
        title: 'List goals',
        description: 'List compact summaries of goals visible to this connection.',
        inputSchema: z.object({
          type: z.enum(['item', 'finance', 'action', 'group']).optional(),
          status: z.enum(publicGoalStatuses).optional(),
          updatedAfter: dateTime.optional(),
          limit: z.number().int().min(1).max(50).optional(),
          cursor: z.string().max(2000).optional(),
        }).strict(),
        annotations: { readOnlyHint: true, openWorldHint: false },
      }, async (input) => toolResult(await this.goals.listGoals(actor, input as any)));

      server.registerTool('get_goal', {
        title: 'Get goal',
        description: 'Read a goal visible to this connection.',
        inputSchema: z.object({ goalId: id }).strict(),
        annotations: { readOnlyHint: true, openWorldHint: false },
      }, async ({ goalId }) => toolResult(await this.goals.getGoal(actor, goalId)));

      if (principal.teamAccess) {
        const { teamId, memberId, role } = principal.teamAccess;
        server.registerTool('get_team_goal_context', {
          description: 'Read your authenticated team member ID and role. Use memberId when claiming a goal.',
          inputSchema: z.object({}).strict(),
          annotations: { readOnlyHint: true, openWorldHint: false },
        }, async () => toolResult({ schemaVersion: '1', teamId, memberId, role }));
      } else {
        server.registerTool('list_wishlist_items', {
          title: 'List wishlist items',
          description: 'List the authenticated Neon Goals user’s to-buy ideas and purchase status.',
          inputSchema: z.object({}).strict(),
          annotations: { readOnlyHint: true, openWorldHint: false },
        }, async () => toolResult({
          schemaVersion: '1',
          items: await this.wishlist.findAll(principal.userId),
        }));

        server.registerTool('list_todos', {
          title: 'List todos',
          description: 'List lightweight actions owned by the authenticated Neon Goals user.',
          inputSchema: z.object({ status: z.enum(['active', 'completed', 'archived']).optional() }).strict(),
          annotations: { readOnlyHint: true, openWorldHint: false },
        }, async ({ status }) => toolResult({
          schemaVersion: '1',
          todos: await this.todos.findAll(principal.userId, status),
        }));
      }
    }

    if (canWrite) {
      server.registerTool('create_goal', {
        title: 'Create goal',
        description: 'Immediately create a Neon Goals goal. The client handles any conversational confirmation. clientRequestId makes retries safe.',
        inputSchema: createGoalSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      }, async (input) => toolResult(await this.goals.createGoal(actor, input as any)));

      if (principal.teamAccess) {
        const teamAccess = principal.teamAccess;
        server.registerTool('assign_goal', {
          description: 'Claim or release your own team goal as a worker; orchestrators may assign to any active member of their team.',
          inputSchema: z.object({ goalId: id, memberId: id.nullable(), clientRequestId: id }).strict(),
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        }, async input => {
          if (input.memberId === undefined) throw new Error('memberId is required; use null to clear');
          return toolResult(await this.goals.assignTeamGoal(teamAccess, { ...input, memberId: input.memberId }));
        });
      } else {
        server.registerTool('create_wishlist_item', {
          title: 'Create wishlist item',
          description: 'Immediately capture a low-commitment to-buy item without starting product research. The client handles conversational confirmation; clientRequestId makes retries safe.',
          inputSchema: z.object({
            title: z.string().trim().min(1).max(200),
            notes: z.string().trim().max(5000).optional(),
            targetBudget: z.number().nonnegative().optional(),
            currency: z.string().regex(/^[A-Z]{3}$/).optional(),
            priority: z.enum(['someday', 'interested', 'soon']).optional(),
            earliestPurchaseDate: z.string().date().optional(),
            clientRequestId: id,
          }).strict(),
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        }, async ({ clientRequestId, ...input }) => toolResult(
          await this.wishlist.createFromMcp(principal.userId, input, clientRequestId),
        ));

        server.registerTool('create_todo', {
          title: 'Create todo',
          description: 'Immediately capture a lightweight action that does not need full goal structure. clientRequestId makes retries safe.',
          inputSchema: z.object({
            title: z.string().trim().min(1).max(200),
            notes: z.string().trim().max(5000).optional(),
            clientRequestId: id,
          }).strict(),
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        }, async ({ clientRequestId, ...input }) => toolResult(
          await this.todos.createFromMcp(principal.userId, input, clientRequestId),
        ));

        server.registerTool('update_todo', {
          title: 'Update todo',
          description: 'Edit a todo or explicitly set it active, completed, or archived. Archived todos can be restored.',
          inputSchema: z.object({
            todoId: id,
            title: z.string().trim().min(1).max(200).optional(),
            notes: z.string().trim().max(5000).nullable().optional(),
            status: z.enum(['active', 'completed', 'archived']).optional(),
            clientRequestId: id,
          }).strict().refine((value) => value.title !== undefined || value.notes !== undefined || value.status !== undefined, {
            message: 'title, notes, or status is required',
          }),
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        }, async ({ todoId, clientRequestId, ...input }) => toolResult(
          await this.todos.updateFromMcp(principal.userId, todoId, input, clientRequestId),
        ));

      }

      server.registerTool('update_goal', {
        title: 'Update goal',
        description: 'Correct common or type-specific fields on an existing goal. The goal type cannot be changed.',
        inputSchema: z.object({
          goalId: id,
          title: z.string().min(1).max(200).optional(),
          description: z.string().max(5000).nullable().optional(),
          deadline: dateTime.nullable().optional(),
          parentGoalId: id.nullable().optional(),
          details: updateDetailsSchema.optional(),
          clientRequestId: id,
          expectedUpdatedAt: dateTime.optional(),
        }).strict(),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      }, async (input) => toolResult(await this.goals.updateGoal(actor, input)));

      server.registerTool('set_goal_status', {
        title: 'Set goal status',
        description: 'Set a goal to active, ready_to_review, completed, or archived. Archiving is reversible.',
        inputSchema: z.object({
          goalId: id,
          status: z.enum(editableGoalStatuses),
          clientRequestId: id,
          expectedUpdatedAt: dateTime.optional(),
        }).strict(),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      }, async (input) => toolResult(await this.goals.setGoalStatus(actor, input)));

      server.registerTool('add_goal_task', {
        title: 'Add goal task',
        description: 'Add a task to an action goal and return the updated goal.',
        inputSchema: z.object({ goalId: id, title: z.string().min(1).max(500), clientRequestId: id }).strict(),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      }, async (input) => toolResult(await this.goals.addGoalTask(actor, input)));

      server.registerTool('update_goal_task', {
        title: 'Update goal task',
        description: 'Set a task title or completion state explicitly. This never toggles state.',
        inputSchema: z.object({
          goalId: id,
          taskId: id,
          title: z.string().min(1).max(500).optional(),
          completed: z.boolean().optional(),
          clientRequestId: id,
          expectedUpdatedAt: dateTime.optional(),
        }).strict().refine((value) => value.title !== undefined || value.completed !== undefined, {
          message: 'title or completed is required',
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      }, async (input) => toolResult(await this.goals.updateGoalTask(actor, input)));

      server.registerTool('remove_goal_task', {
        title: 'Remove goal task',
        description: 'Permanently remove one task from an action goal. Prefer updating it unless removal is intended.',
        inputSchema: z.object({ goalId: id, taskId: id, clientRequestId: id }).strict(),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      }, async (input) => toolResult(await this.goals.removeGoalTask(actor, input)));
    }

    return server;
  }
}
