import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PrismaClient } from '@prisma/client';
import { createDiscordWorkroomMcp } from './workroom-agent-mcp-host';
import { createWorkroomMcpTaskPort } from './workroom-agent-mcp-read-port';

const url = process.env.WORKROOM_TEST_DATABASE_URL;

test.skipIf(!url)('MCP assignment requires separate authority and an eligible live same-project grant', async () => {
  const db = new PrismaClient({ datasourceUrl: url });
  const rollback = new Error('Rollback assignment fixtures');
  try {
    await db.$transaction(async tx => {
      const owner = await tx.user.create({
        data: { name: 'Assignment fixture', email: randomUUID() + '@example.invalid' },
      });
      const makeProject = () => tx.workroomProject.create({
        data: { ownerId: owner.id, title: 'Fixture', outcome: 'Private',
          tasks: { create: { title: 'Fixture task', acceptance: 'Private' } } },
        include: { tasks: true },
      });
      const project = await makeProject();
      const other = await makeProject();
      const [task] = project.tasks;
      const [foreignTask] = other.tasks;
      const expiresAt = new Date(Date.now() + 60_000);
      const issuer = 'fixture-issuer';
      const binding = { issuer, subject: 'fixture-assigner', projectId: project.id };
      const caller = await tx.workroomAgentGrant.create({
        data: { ...binding, expiresAt, canReadTasks: true, canUpdateTasks: true },
      });
      const targetData = { issuer, subject: 'fixture-target', expiresAt, canReadTasks: true };
      const target = await tx.workroomAgentGrant.create({
        data: { ...targetData, projectId: project.id },
      });
      const foreign = await tx.workroomAgentGrant.create({
        data: { ...targetData, projectId: other.id, canBeAssignedTasks: true },
      });

      const port = createWorkroomMcpTaskPort(tx);
      const conversationId = '123456789012345678';
      const server = await createDiscordWorkroomMcp(
        () => ({ discordConversationId: conversationId, assertCurrent() {} }),
        async () => ({ conversationId, ...binding, operations: ['assign', 'get'] }),
        port,
      );
      if (!server) throw new Error('MCP fixture did not open');
      const client = new Client({ name: 'workroom-assignment-fixture', version: '0.0.1' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const assign = (assigneeId = target.id, expectedRevision = task.revision, taskId = task.id) =>
        client.callTool({ name: 'workroom_assign_item', arguments: { assigneeId, expectedRevision, taskId } });
      try {
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual([
          'workroom_assign_item', 'workroom_get_item',
        ]);
        expect(caller.canAssignTasks).toBe(false);
        expect(target.canBeAssignedTasks).toBe(false);
        expect((await assign()).isError).toBe(true);
        await tx.workroomAgentGrant.update({ where: { id: caller.id }, data: { canAssignTasks: true } });
        expect((await assign()).isError).toBe(true);
        await tx.workroomAgentGrant.update({ where: { id: target.id }, data: { canBeAssignedTasks: true, canReadTasks: false } });
        expect((await assign()).isError).toBe(true);
        await tx.workroomAgentGrant.update({ where: { id: target.id }, data: { canReadTasks: true, expiresAt: new Date(0) } });
        expect((await assign()).isError).toBe(true);
        await tx.workroomAgentGrant.update({ where: { id: target.id }, data: { expiresAt, revokedAt: new Date() } });
        expect((await assign()).isError).toBe(true);
        await tx.workroomAgentGrant.update({ where: { id: target.id }, data: { revokedAt: null } });
        expect((await assign(foreign.id)).isError).toBe(true);
        expect((await assign(target.id, foreignTask.revision, foreignTask.id)).isError).toBe(true);
        expect((await assign(target.id, randomUUID())).isError).toBe(true);

        const result = await assign();
        const stored = await tx.workroomTask.findUniqueOrThrow({ where: { id: task.id } });
        expect(stored.assigneeGrantId).toBe(target.id);
        expect(stored.revision).not.toBe(task.revision);
        const item = { id: task.id, projectId: project.id, title: task.title,
          state: 'pending', assigneeId: target.id, revision: stored.revision };
        expect(result.structuredContent).toEqual({ item });
        expect((await client.callTool({ name: 'workroom_get_item', arguments: { taskId: task.id } })).structuredContent)
          .toEqual({ item: { ...item, acceptance: task.acceptance } });
        expect((await assign()).isError).toBe(true);
        expect((await assign(target.id, stored.revision)).isError).toBe(true);

        const another = await tx.workroomAgentGrant.create({
          data: { ...targetData, subject: 'fixture-target-2', projectId: project.id, canBeAssignedTasks: true },
        });
        await tx.workroomAgentGrant.update({ where: { id: caller.id }, data: { revokedAt: new Date() } });
        expect((await assign(another.id, stored.revision)).isError).toBe(true);
        await tx.workroomAgentGrant.update({ where: { id: caller.id }, data: { revokedAt: null } });
        const active = await tx.workroomTask.update({ where: { id: task.id }, data: { state: 'in_progress' } });
        expect((await assign(another.id, active.revision)).isError).toBe(true);
        expect((await tx.workroomTask.findUniqueOrThrow({ where: { id: task.id } })).assigneeGrantId).toBe(target.id);
        expect((await tx.workroomTask.findUniqueOrThrow({ where: { id: foreignTask.id } })).assigneeGrantId).toBeNull();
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
