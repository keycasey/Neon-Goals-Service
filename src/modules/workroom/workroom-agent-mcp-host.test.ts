import { describe, expect, it, mock } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createDiscordWorkroomMcp } from './workroom-agent-mcp-host';

const conversationId = '123456789012345678';
const mapping = { conversationId, issuer: 'fixture', subject: 'agent-a', projectId: 'project-a', operations: ['list'] };
const port = () => ({
  list: mock(async () => []),
  get: mock(async () => null),
  claim: mock(async () => null),
  update: mock(async () => null),
  assign: mock(async () => null),
});

describe('Discord Workroom host seam', () => {
  it('does not resolve policy without current host admission', async () => {
    const lookup = mock(async () => mapping);
    expect(await createDiscordWorkroomMcp(() => undefined, lookup, port())).toBeUndefined();
    expect(await createDiscordWorkroomMcp(() => ({
      discordConversationId: conversationId,
      assertCurrent: () => { throw new Error('revoked'); },
    }), lookup, port())).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('does not mount on foreign policy or admission lost during lookup', async () => {
    let revoked = false;
    const read = () => ({
      discordConversationId: conversationId,
      assertCurrent: () => { if (revoked) throw new Error('revoked'); },
    });
    expect(await createDiscordWorkroomMcp(read, async () => ({
      ...mapping, conversationId: '234567890123456789',
    }), port())).toBeUndefined();
    expect(await createDiscordWorkroomMcp(read, async () => {
      revoked = true;
      return mapping;
    }, port())).toBeUndefined();
  });

  it('pins the identity and project, and rechecks live policy on an open client', async () => {
    let current = { ...mapping };
    let revoked = false;
    const workroom = port();
    const lookup = mock(async () => current);
    const server = await createDiscordWorkroomMcp(() => ({
      discordConversationId: conversationId,
      assertCurrent: () => { if (revoked) throw new Error('revoked'); },
    }), lookup, workroom);
    if (!server) throw new Error('Fixture did not mount');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'fixture', version: '1' });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      expect((await client.listTools()).tools.map(t => t.name)).toEqual(['workroom_list_items']);
      const call = () => client.callTool({ name: 'workroom_list_items', arguments: {} });
      expect((await call()).structuredContent).toEqual({ items: [] });
      for (const change of [
        { projectId: 'other-project' }, { subject: 'other-agent' }, { issuer: 'other-issuer' }, { operations: [] },
      ]) {
        current = { ...mapping, ...change };
        expect((await call()).isError).toBe(true);
      }
      current = mapping;
      revoked = true;
      expect((await call()).isError).toBe(true);
      expect(workroom.list).toHaveBeenCalledTimes(1);
      expect(lookup.mock.calls).toEqual(Array.from({ length: 6 }, () => [conversationId]));
    } finally {
      await client.close();
      await server.close();
    }
  });
});
