import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PrismaClient } from '@prisma/client';
import { createDiscordWorkroomMcp } from './workroom-agent-mcp-host';
import { createWorkroomMcpReadPort } from './workroom-agent-mcp-read-port';

const url = process.env.WORKROOM_TEST_DATABASE_URL;

test.skipIf(!url)('MCP reads require a current explicit grant in PostgreSQL, even with stale host policy', async () => {
  const db = new PrismaClient({ datasourceUrl: url });
  const rollback = new Error('Rollback Workroom read fixtures');
  try {
    await db.$transaction(async tx => {
      const user = (isDemo: boolean) => tx.user.create({
        data: { isDemo, name: 'Read fixture', email: randomUUID() + '@example.invalid' },
      });
      const owner = await user(false);
      const demo = await user(true);
      const project = (ownerId: string, withTask = true) => tx.workroomProject.create({
        data: {
          ownerId, title: 'Fixture project', outcome: 'Private outcome',
          tasks: withTask ? { create: { title: 'Private task', acceptance: 'Private acceptance' } } : undefined,
        },
        include: { tasks: true },
      });
      const [allowed, other, demoProject, empty] = [
        await project(owner.id), await project(owner.id), await project(demo.id), await project(owner.id, false),
      ];
      const task = allowed.tasks[0];
      const principal = { issuer: 'fixture-issuer', subject: 'fixture-conversation' };
      const expiry = new Date(Date.now() + 60_000);
      const grant = await tx.workroomAgentGrant.create({
        data: { ...principal, projectId: allowed.id, canUpdateTasks: true, expiresAt: expiry },
      });
      await tx.workroomAgentGrant.createMany({
        data: [demoProject.id, empty.id].map(projectId => ({
          ...principal, projectId, canReadTasks: true, expiresAt: expiry,
        })),
      });
      const port = createWorkroomMcpReadPort(tx);
      const binding = { ...principal, projectId: allowed.id };
      const conversationId = '123456789012345678';
      const server = await createDiscordWorkroomMcp(
        () => ({ discordConversationId: conversationId, assertCurrent() {} }),
        async () => ({ conversationId, ...binding, operations: ['list', 'get'] }),
        port,
      );
      if (!server) throw new Error('MCP fixture did not open');
      const client = new Client({ name: 'workroom-read-fixture', version: '0.0.1' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      try {
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        const list = () => client.callTool({ name: 'workroom_list_items', arguments: { limit: 1 } });
        const get = (taskId: string) => client.callTool({ name: 'workroom_get_item', arguments: { taskId } });
        expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual([
          'workroom_get_item', 'workroom_list_items',
        ]);
        expect(grant.canReadTasks).toBe(false);
        expect((await list()).isError).toBe(true);
        expect((await get(task.id)).isError).toBe(true);

        await tx.workroomAgentGrant.update({ where: { id: grant.id }, data: { canReadTasks: true } });
        const item = {
          id: task.id, projectId: allowed.id, title: task.title, state: 'pending',
          revision: task.revision, assigneeId: null,
        };
        expect((await list()).structuredContent).toEqual({ items: [item] });
        expect((await get(task.id)).structuredContent).toEqual({ item: { ...item, acceptance: task.acceptance } });
        expect((await get(other.tasks[0].id)).isError).toBe(true);
        expect((await get(randomUUID())).isError).toBe(true);
        expect(await port.get({ ...binding, issuer: 'foreign-issuer' }, { taskId: task.id })).toBeNull();
        expect(await port.get({ ...binding, subject: 'foreign-subject' }, { taskId: task.id })).toBeNull();
        expect(await port.get({ ...binding, projectId: demoProject.id }, { taskId: demoProject.tasks[0].id })).toBeNull();
        await expect(port.list({ ...binding, projectId: other.id }, { limit: 1 })).rejects.toThrow();
        expect(await port.list({ ...binding, projectId: empty.id }, { limit: 1 })).toEqual([]);

        await tx.workroomTask.update({ where: { id: task.id }, data: { state: 'in_progress' } });
        const changed = await port.get(binding, { taskId: task.id });
        expect(changed?.state).toBe('in_progress');
        expect(changed?.revision).not.toBe(task.revision);
        await tx.workroomAgentGrant.update({ where: { id: grant.id }, data: { expiresAt: new Date(0) } });
        expect((await list()).isError).toBe(true);
        expect((await get(task.id)).isError).toBe(true);
        await tx.workroomAgentGrant.update({ where: { id: grant.id }, data: { expiresAt: expiry, revokedAt: new Date() } });
        expect((await list()).isError).toBe(true);
        expect((await get(task.id)).isError).toBe(true);
      } finally {
        await client.close();
        await server.close();
      }
      throw rollback;
    }, { timeout: 10000 });
  } catch (error) {
    if (error !== rollback) throw error;
  } finally {
    await db.$disconnect();
  }
}, 15000);
