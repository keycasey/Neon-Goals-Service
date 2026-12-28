import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PrismaClient } from '@prisma/client';
import { createDiscordWorkroomMcp } from './workroom-agent-mcp-host';
import { createWorkroomMcpTaskPort } from './workroom-agent-mcp-read-port';

const url = process.env.WORKROOM_TEST_DATABASE_URL;

test.skipIf(!url)('MCP task advance requires both live grants and the current task revision', async () => {
  const db = new PrismaClient({ datasourceUrl: url });
  const rollback = new Error('Rollback Workroom update fixtures');
  try {
    await db.$transaction(async tx => {
      const user = (isDemo: boolean) => tx.user.create({
        data: { isDemo, name: 'Task fixture', email: randomUUID() + '@example.invalid' },
      });
      const owner = await user(false);
      const demo = await user(true);
      const project = (ownerId: string) => tx.workroomProject.create({
        data: {
          ownerId, title: 'Fixture project', outcome: 'Private outcome',
          tasks: { create: [
            { title: 'First task', acceptance: 'Private acceptance' },
            { title: 'Second task', acceptance: 'Private acceptance' },
          ] },
        },
        include: { tasks: { orderBy: { title: 'asc' } } },
      });
      const [allowed, foreign, demoProject] = [
        await project(owner.id), await project(owner.id), await project(demo.id),
      ];
      const [task, second] = allowed.tasks;
      const principal = { issuer: 'fixture-issuer', subject: 'fixture-conversation' };
      const binding = { ...principal, projectId: allowed.id };
      const expiresAt = new Date(Date.now() + 60_000);
      const grant = await tx.workroomAgentGrant.create({
        data: { ...binding, expiresAt, canReadTasks: true },
      });
      await tx.workroomAgentGrant.create({
        data: { ...principal, projectId: demoProject.id, expiresAt, canReadTasks: true, canUpdateTasks: true },
      });

      const port = createWorkroomMcpTaskPort(tx);
      const conversationId = '123456789012345678';
      const server = await createDiscordWorkroomMcp(
        () => ({ discordConversationId: conversationId, assertCurrent() {} }),
        async () => ({ conversationId, ...binding, operations: ['update'] }),
        port,
      );
      if (!server) throw new Error('MCP fixture did not open');
      const client = new Client({ name: 'workroom-update-fixture', version: '0.0.1' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const args = (target: typeof task) => ({
        taskId: target.id, expectedRevision: target.revision, state: 'in_progress' as const,
      });
      const advance = (input = args(task)) => client.callTool({
        name: 'workroom_update_item', arguments: input,
      });
      try {
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(['workroom_update_item']);
        expect((await advance()).isError).toBe(true);
        await tx.workroomAgentGrant.update({ where: { id: grant.id }, data: { canUpdateTasks: true, canReadTasks: false } });
        expect((await advance()).isError).toBe(true);
        await tx.workroomAgentGrant.update({ where: { id: grant.id }, data: { canReadTasks: true } });

        expect((await advance({ ...args(task), expectedRevision: 'not-a-uuid' })).isError).toBe(true);
        expect((await advance({ ...args(task), expectedRevision: randomUUID() })).isError).toBe(true);
        expect((await advance(args(foreign.tasks[0]))).isError).toBe(true);
        expect(await port.update({ ...binding, issuer: 'foreign-issuer' }, args(task))).toBeNull();
        expect(await port.update({ ...binding, subject: 'foreign-subject' }, args(task))).toBeNull();
        expect(await port.update({ ...binding, projectId: demoProject.id }, args(demoProject.tasks[0]))).toBeNull();
        expect(await port.update(binding, { ...args(task), state: 'blocked' })).toBeNull();

        const result = await advance();
        expect(result.isError).not.toBe(true);
        const persisted = await tx.workroomTask.findUniqueOrThrow({ where: { id: task.id } });
        expect(persisted.state).toBe('in_progress');
        expect(persisted.revision).not.toBe(task.revision);
        expect(result.structuredContent).toEqual({
          item: { id: task.id, projectId: allowed.id, title: task.title, state: 'in_progress', revision: persisted.revision, assigneeId: null },
        });
        expect((await advance()).isError).toBe(true);
        expect((await advance(args(persisted))).isError).toBe(true);

        await tx.workroomAgentGrant.update({ where: { id: grant.id }, data: { expiresAt: new Date(0) } });
        expect((await advance(args(second))).isError).toBe(true);
        await tx.workroomAgentGrant.update({ where: { id: grant.id }, data: { expiresAt, revokedAt: new Date() } });
        expect((await advance(args(second))).isError).toBe(true);
        const untouched = await tx.workroomTask.findMany({
          where: { id: { in: [second.id, foreign.tasks[0].id, demoProject.tasks[0].id] } },
        });
        expect(untouched).toHaveLength(3);
        expect(untouched.every(item => item.state === 'pending')).toBe(true);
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
