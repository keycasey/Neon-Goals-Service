import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';

const id = z.string().min(1).max(160).regex(/^[A-Za-z0-9_-]+$/);
const summary = z.object({
  projectId: id,
  id,
  title: z.string().min(1).max(500),
  state: z.enum(['pending', 'in_progress', 'blocked', 'completed']),
  assigneeId: id.nullable(),
  revision: id,
});
const detail = summary.extend({ acceptance: z.string().max(5000) });
type Summary = z.output<typeof summary>;
type Detail = z.output<typeof detail>;

export type WorkroomMcpOperation = 'list' | 'get' | 'claim' | 'update' | 'assign';
export type WorkroomMcpBinding = Readonly<{ issuer: string; subject: string; projectId: string; discordConversationId?: string }>;
type Target = { taskId: string };
type Change = Target & { expectedRevision: string };

// The host supplies this port, not the MCP client. Every call must atomically
// recheck current project membership, operation, task and assignable target in
// its authoritative service. Claim uses the existing OMB lease, not a new queue.
export interface WorkroomMcpPort {
  list(binding: WorkroomMcpBinding, input: { limit: number }): Promise<Summary[]>;
  get(binding: WorkroomMcpBinding, input: Target): Promise<Detail | null>;
  claim(binding: WorkroomMcpBinding, input: Change): Promise<Summary | null>;
  update(binding: WorkroomMcpBinding, input: Change & { state: 'in_progress' | 'blocked' }): Promise<Summary | null>;
  assign(binding: WorkroomMcpBinding, input: Change & { assigneeId: string }): Promise<Summary | null>;
}

function result(value: Record<string, unknown>) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], structuredContent: value };
}

function denied() {
  return { isError: true, content: [{ type: 'text' as const, text: 'Workroom operation unavailable.' }] };
}

// Standalone adapter, not mounted on the personal Neon MCP server. The binding
// and discovery capabilities must come from a trusted, admitted host context.
export function createWorkroomAgentMcp(
  admitted: WorkroomMcpBinding,
  discovery: ReadonlySet<WorkroomMcpOperation>,
  port: WorkroomMcpPort,
  // Recheck the host's current conversation admission on every call. This
  // does not replace atomic authorization inside the authoritative port.
  isAdmitted: (binding: WorkroomMcpBinding, operation: WorkroomMcpOperation) => Promise<boolean>,
) {
  const binding = Object.freeze({ ...admitted });
  const server = new McpServer({ name: 'neon-workroom-agent', version: '0.1.0' });
  if (!binding.issuer || !id.safeParse(binding.subject).success || !id.safeParse(binding.projectId).success) {
    return server;
  }
  const change = { taskId: id, expectedRevision: id };

  async function single(
    operation: WorkroomMcpOperation,
    taskId: string,
    call: () => Promise<Summary | null>,
    shape: typeof summary | typeof detail = summary,
  ) {
    try {
      if (await isAdmitted(binding, operation) !== true) return denied();
      const value = shape.parse(await call());
      return value.projectId === binding.projectId && value.id === taskId ? result({ item: value }) : denied();
    } catch {
      return denied();
    }
  }

  if (discovery.has('list')) server.registerTool('workroom_list_items', {
    description: 'List work items in the admitted project.',
    inputSchema: z.strictObject({ limit: z.number().int().min(1).max(50).default(20) }),
  }, async ({ limit }) => {
    try {
      if (await isAdmitted(binding, 'list') !== true) return denied();
      const items = z.array(summary).max(limit).parse(await port.list(binding, { limit }));
      return items.every(item => item.projectId === binding.projectId) ? result({ items }) : denied();
    } catch { return denied(); }
  });
  if (discovery.has('get')) server.registerTool('workroom_get_item', {
    description: 'Read one work item in the admitted project.',
    inputSchema: z.strictObject({ taskId: id }),
  }, async (input) => single('get', input.taskId, () => port.get(binding, input), detail));
  if (discovery.has('claim')) server.registerTool('workroom_claim_item', {
    description: 'Request an existing task lease as the admitted agent.',
    inputSchema: z.strictObject(change),
  }, async (input) => single('claim', input.taskId, () => port.claim(binding, input)));
  if (discovery.has('update')) server.registerTool('workroom_update_item', {
    description: 'Update an active work item without completing or closing it.',
    inputSchema: z.strictObject({ ...change, state: z.enum(['in_progress', 'blocked']) }),
  }, async (input) => single('update', input.taskId, () => port.update(binding, input)));
  if (discovery.has('assign')) server.registerTool('workroom_assign_item', {
    description: 'Assign to an eligible project agent when the caller has explicit assignment rights.',
    inputSchema: z.strictObject({ ...change, assigneeId: id }),
  }, async (input) => single('assign', input.taskId, () => port.assign(binding, input)));
  return server;
}
