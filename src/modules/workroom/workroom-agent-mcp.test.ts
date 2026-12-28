import { describe, expect, it } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createWorkroomAgentMcp, type WorkroomMcpPort } from './workroom-agent-mcp';

type Operation = keyof WorkroomMcpPort;
const admitted = { issuer: 'fixture', subject: 'agent-a', projectId: 'project-a' };
const task = {
  projectId: 'project-a', id: 'task-a', title: 'Update a fixture',
  state: 'pending' as const, assigneeId: null, revision: 'r1', acceptance: 'Check the fixture',
};
const change = { taskId: task.id, expectedRevision: 'r1' };

async function fixture(discovery: Operation[], live: Operation[], run: (f: {
  client: Client;
  auth: Set<Operation>;
  calls: Operation[];
  admission: Set<Operation>;
}) => Promise<void>, overrides: Partial<WorkroomMcpPort> = {}) {
  const auth = new Set(live);
  const admission = new Set(discovery);
  const calls: Operation[] = [];
  function allowed(op: Operation, context: typeof admitted, taskId?: string) {
    calls.push(op);
    return auth.has(op) && context.issuer === admitted.issuer && context.subject === admitted.subject
      && context.projectId === task.projectId && (!taskId || taskId === task.id);
  }
  const port: WorkroomMcpPort = {
    list: async (ctx) => allowed('list', ctx) ? [task] : [],
    get: async (ctx, input) => allowed('get', ctx, input.taskId) ? task : null,
    claim: async (ctx, input) => allowed('claim', ctx, input.taskId) && input.expectedRevision === 'r1'
      ? { ...task, state: 'in_progress', assigneeId: ctx.subject } : null,
    update: async (ctx, input) => allowed('update', ctx, input.taskId) && input.expectedRevision === 'r1'
      ? { ...task, state: input.state } : null,
    assign: async (ctx, input) => allowed('assign', ctx, input.taskId) && input.expectedRevision === 'r1'
      && input.assigneeId === 'agent-b' ? { ...task, assigneeId: input.assigneeId } : null,
    ...overrides,
  };
  const server = createWorkroomAgentMcp(admitted, new Set(discovery), port, async (_, op) => admission.has(op));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'isolated-test', version: '1' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try { await run({ client, auth, calls, admission }); }
  finally { await client.close(); await server.close(); }
}

describe('standalone Workroom agent MCP', () => {
  it('discovers only the admitted actions and keeps list less detailed than get', async () => {
    await fixture(['list', 'get'], ['list', 'get'], async ({ client }) => {
      expect((await client.listTools()).tools.map(tool => tool.name).sort())
        .toEqual(['workroom_get_item', 'workroom_list_items']);
      const list = await client.callTool({ name: 'workroom_list_items', arguments: {} });
      expect(JSON.stringify(list)).toContain('task-a');
      expect(JSON.stringify(list)).not.toContain('Check the fixture');
      const get = await client.callTool({ name: 'workroom_get_item', arguments: { taskId: task.id } });
      expect(get.structuredContent).toEqual({ item: task });
    });
  });

  it('rejects substituted bindings and delegates current authorization on each call', async () => {
    await fixture(['get', 'claim'], ['get', 'claim'], async ({ client, auth, calls }) => {
      const get = (args: object) => client.callTool({ name: 'workroom_get_item', arguments: args });
      expect((await get({ taskId: task.id, projectId: 'other' })).isError).toBe(true);
      expect((await get({ taskId: task.id, subject: 'other' })).isError).toBe(true);
      expect(calls).toEqual([]);
      expect((await get({ taskId: 'foreign-task' })).isError).toBe(true);
      auth.delete('claim');
      expect((await client.callTool({ name: 'workroom_claim_item', arguments: change })).isError).toBe(true);
      expect(calls).toEqual(['get', 'claim']);
    });
  });

  it('denies known tools before reaching the port when conversation access is revoked', async () => {
    const ops = ['list', 'get', 'claim', 'update', 'assign'] as const;
    await fixture([...ops], [...ops], async ({ client, admission, calls }) => {
      expect((await client.listTools()).tools).toHaveLength(5);
      admission.clear();
      const requests = [
        ['list_items', {}],
        ['get_item', { taskId: task.id }],
        ['claim_item', change],
        ['update_item', { ...change, state: 'blocked' }],
        ['assign_item', { ...change, assigneeId: 'agent-b' }],
      ] as const;
      for (const [op, args] of requests) {
        expect((await client.callTool({ name: 'workroom_' + op, arguments: args })).isError).toBe(true);
      }
      expect(calls).toEqual([]);
    });
  });

  it('exercises claim, update and separate assignment grant without allowing completion', async () => {
    await fixture(['claim', 'update', 'assign'], ['claim', 'update'], async ({ client, auth }) => {
      const invoke = (op: string, args: object) => client.callTool({ name: 'workroom_' + op + '_item', arguments: args });
      expect(JSON.stringify((await invoke('claim', change)).structuredContent)).toContain('agent-a');
      expect((await invoke('claim', { ...change, expectedRevision: 'old' })).isError).toBe(true);
      expect(JSON.stringify((await invoke('update', { ...change, state: 'blocked' })).structuredContent)).toContain('blocked');
      expect((await invoke('update', { ...change, state: 'completed' })).isError).toBe(true);
      expect((await invoke('assign', { ...change, assigneeId: 'agent-b' })).isError).toBe(true);
      auth.add('assign');
      expect((await invoke('assign', { ...change, assigneeId: 'outside-project' })).isError).toBe(true);
      expect(JSON.stringify((await invoke('assign', { ...change, assigneeId: 'agent-b' })).structuredContent)).toContain('agent-b');
    });
  });

  it('fails closed on foreign port rows and does not echo internal errors', async () => {
    await fixture(['list', 'get'], ['list', 'get'], async ({ client }) => {
      const list = await client.callTool({ name: 'workroom_list_items', arguments: {} });
      const get = await client.callTool({ name: 'workroom_get_item', arguments: { taskId: task.id } });
      expect(list.isError).toBe(true);
      expect(get.isError).toBe(true);
      expect(JSON.stringify([list, get])).not.toMatch(/foreign-project|internal-diagnostic/);
    }, {
      list: async () => [{ ...task, projectId: 'foreign-project' }],
      get: async () => { throw new Error('internal-diagnostic'); },
    });
  });
});
