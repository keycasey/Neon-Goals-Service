import { describe, expect, it, mock } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServerFactory } from './mcp-server.factory';

async function connectedFactory(scopes: string[], overrides: Record<string, unknown> = {}) {
  const goals = {
    listGoals: mock(async () => ({ schemaVersion: '1', goals: [], nextCursor: null })),
    getGoal: mock(async () => ({ schemaVersion: '1', goal: { id: 'goal-1' } })),
    createGoal: mock(async () => ({ schemaVersion: '1', goal: { id: 'goal-1' }, applied: true, summary: 'created' })),
    updateGoal: mock(async () => ({})),
    setGoalStatus: mock(async () => ({})),
    addGoalTask: mock(async () => ({})),
    updateGoalTask: mock(async () => ({})),
    removeGoalTask: mock(async () => ({})),
    ...overrides,
  } as any;
  const wishlist = {
    findAll: mock(async () => []),
    createFromMcp: mock(async () => ({ schemaVersion: '1', item: { id: 'wish-1' }, applied: true })),
  } as any;
  const todos = {
    findAll: mock(async () => []),
    createFromMcp: mock(async () => ({ schemaVersion: '1', todo: { id: 'todo-1' }, applied: true })),
    updateFromMcp: mock(async () => ({ schemaVersion: '1', todo: { id: 'todo-1' }, applied: true })),
  } as any;
  const server = new McpServerFactory(goals, wishlist, todos).create({ userId: 'user-1', grantId: 'grant-1', scopes });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, server, goals, wishlist, todos };
}

describe('McpServerFactory', () => {
  it('only exposes read tools to a read-only grant', async () => {
    const { client, server } = await connectedFactory(['goals:read']);
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual(['get_goal', 'list_goals', 'list_todos', 'list_wishlist_items']);
    await client.close();
    await server.close();
  });

  it('exposes goal and wishlist tools to a write grant', async () => {
    const { client, server } = await connectedFactory(['goals:write']);
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual([
      'add_goal_task',
      'create_goal',
      'create_todo',
      'create_wishlist_item',
      'get_goal',
      'list_goals',
      'list_todos',
      'list_wishlist_items',
      'remove_goal_task',
      'set_goal_status',
      'update_goal',
      'update_goal_task',
      'update_todo',
    ]);
    const createGoal = tools.tools.find((tool) => tool.name === 'create_goal');
    expect(createGoal?.inputSchema.type).toBe('object');
    expect(createGoal?.inputSchema.properties).toHaveProperty('type');
    expect(createGoal?.inputSchema.properties).toHaveProperty('title');
    expect(createGoal?.inputSchema.properties).toHaveProperty('details');
    expect(createGoal?.inputSchema.properties).toHaveProperty('clientRequestId');
    await client.close();
    await server.close();
  });

  it('allows read-only clients to filter goals by backlog without expanding Todo statuses', async () => {
    const { client, server, goals, todos } = await connectedFactory(['goals:read']);
    try {
      const filter = { status: 'backlog' };
      const result = await client.callTool({ name: 'list_goals', arguments: filter });
      expect(result.isError).not.toBe(true);
      expect(goals.listGoals).toHaveBeenCalledWith('user-1', filter);
      const invalid = await client.callTool({ name: 'list_todos', arguments: filter });
      expect(invalid.isError).toBe(true);
      expect(todos.findAll).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('does not accept backlog in existing goal write inputs', async () => {
    const { client, server, goals } = await connectedFactory(['goals:write']);
    try {
      for (const [name, args] of [
        ['create_goal', { type: 'action', title: 'Test', details: {} }],
        ['update_goal', { goalId: 'goal-1' }],
        ['set_goal_status', { goalId: 'goal-1' }],
      ] as const) {
        const result = await client.callTool({
          name, arguments: { ...args, status: 'backlog', clientRequestId: 'backlog-test' },
        });
        expect(result.isError).toBe(true);
      }
      expect(goals.createGoal).not.toHaveBeenCalled();
      expect(goals.updateGoal).not.toHaveBeenCalled();
      expect(goals.setGoalStatus).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('passes the authenticated user boundary to todo handlers', async () => {
    const { client, server, todos } = await connectedFactory(['goals:write']);
    await client.callTool({
      name: 'create_todo',
      arguments: { title: 'Dusting', clientRequestId: 'todo-1' },
    });
    expect(todos.createFromMcp).toHaveBeenCalledWith('user-1', { title: 'Dusting' }, 'todo-1');
    await client.close();
    await server.close();
  });

  it('passes the authenticated user boundary to wishlist handlers', async () => {
    const { client, server, wishlist } = await connectedFactory(['goals:write']);
    await client.callTool({
      name: 'create_wishlist_item',
      arguments: { title: 'Bidet', clientRequestId: 'sticky-note-1' },
    });
    expect(wishlist.createFromMcp).toHaveBeenCalledWith(
      'user-1',
      { title: 'Bidet' },
      'sticky-note-1',
    );
    await client.close();
    await server.close();
  });

  it('passes the authenticated user boundary to tool handlers', async () => {
    const { client, server, goals } = await connectedFactory(['goals:read']);
    const result = await client.callTool({ name: 'get_goal', arguments: { goalId: 'goal-1' } });
    expect(goals.getGoal).toHaveBeenCalledWith('user-1', 'goal-1');
    expect(result.structuredContent).toEqual({ schemaVersion: '1', goal: { id: 'goal-1' } });
    await client.close();
    await server.close();
  });

  it('rejects unknown fields before calling the application service', async () => {
    const { client, server, goals } = await connectedFactory(['goals:write']);
    const result = await client.callTool({
      name: 'create_goal',
      arguments: {
        type: 'action',
        title: 'Ship it',
        details: {},
        clientRequestId: 'req-1',
        surprise: true,
      },
    });
    expect(result.isError).toBe(true);
    expect(goals.createGoal).not.toHaveBeenCalled();
    await client.close();
    await server.close();
  });
});
