import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PrismaClient } from '@prisma/client';
import { createDiscordWorkroomMcp } from './workroom-agent-mcp-host';
import { createWorkroomMcpPolicyResolver } from './workroom-agent-mcp-policy';
import { createWorkroomMcpTaskPort } from './workroom-agent-mcp-read-port';

const url = process.env.WORKROOM_TEST_DATABASE_URL;
test.skipIf(!url)('MCP discovery intersects explicit route scope with live PostgreSQL grants', async () => {
  const db = new PrismaClient({ datasourceUrl: url });
  const rollback = new Error('Rollback discovery fixture');
  try {
    await db.$transaction(async tx => {
      const owner = await tx.user.create({
        data: { name: 'Discovery fixture', email: randomUUID() + '@example.invalid' },
      });
      const project = await tx.workroomProject.create({
        data: { ownerId: owner.id, title: 'Fixture', outcome: 'Private',
          tasks: { create: { title: 'Fixture task', acceptance: 'Private' } } },
        include: { tasks: true },
      });
      const conversationId = '123456789012345678';
      let route = { conversationId, projectId: project.id, issuer: 'fixture-issuer', subject: 'fixture-subject',
        enabledOperations: ['list', 'get', 'assign'] as const };
      const resolvePolicy = createWorkroomMcpPolicyResolver(tx, async () => route);
      const port = createWorkroomMcpTaskPort(tx);
      const open = () => createDiscordWorkroomMcp(
        () => ({ discordConversationId: conversationId, assertCurrent() {} }), resolvePolicy, port,
      );
      expect(await open()).toBeUndefined();
      const { projectId, issuer, subject } = route;
      const expiresAt = new Date(Date.now() + 60_000);
      const grant = await tx.workroomAgentGrant.create({ data: {
        projectId, issuer, subject, expiresAt, canClaimTasks: true, canUpdateTasks: true, canAssignTasks: true,
      } });
      expect(await open()).toBeUndefined();
      await tx.workroomAgentGrant.update({ where: { id: grant.id }, data: { canReadTasks: true, canAssignTasks: false } });
      const server = await open();
      if (!server) throw new Error('Discovery fixture did not open');
      const client = new Client({ name: 'discovery-fixture', version: '0.0.1' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      try {
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        expect((await client.listTools()).tools.map(tool => tool.name).sort())
          .toEqual(['workroom_get_item', 'workroom_list_items']);
        const list = () => client.callTool({ name: 'workroom_list_items', arguments: {} });
        expect((await list()).isError).not.toBe(true);
        await tx.workroomAgentGrant.update({ where: { id: grant.id }, data: { expiresAt: new Date(0) } });
        expect(await open()).toBeUndefined();
        expect((await list()).isError).toBe(true);
        await tx.workroomAgentGrant.update({ where: { id: grant.id }, data: { expiresAt, revokedAt: new Date() } });
        expect(await open()).toBeUndefined();
        expect((await list()).isError).toBe(true);
        await tx.workroomAgentGrant.update({ where: { id: grant.id }, data: { revokedAt: null } });
        route = { ...route, conversationId: '234567890123456789' };
        expect(await open()).toBeUndefined();
        expect((await list()).isError).toBe(true);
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
