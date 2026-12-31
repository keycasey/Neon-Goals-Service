import { expect, test } from 'bun:test';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { JwtService } from '@nestjs/jwt';
import { openWorkroomAgent, openWorkroomReads } from './workroom-agent-read-client';

test('exposes claim only through a ready private adapter for the exact current run and grant', async () => {
  const issuer = 'fixture-issuer', subject = 'fixture-subject';
  const conversationId = '100000000000000001';
  const grant = { projectId: 'fixture-project', grantId: 'fixture-grant' };
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { format: 'pem', type: 'spki' },
    privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
  });
  const jwt = new JwtService({ publicKey });
  const item = { projectId: grant.projectId, id: 'fixture-task', title: 'Synthetic task',
    assigneeId: null, state: 'pending' as const, revision: randomUUID() };
  const readOps: string[] = [];
  const http = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
    try {
      const path = new URL(req.url).pathname;
      const token = req.headers.get('Authorization')?.replace(/^Bearer /, '');
      if (req.method !== 'POST' || path !== '/api/workroom/agent/read' || !token) return new Response(null, { status: 404 });
      const payload = jwt.verify(token, { issuer, audience: 'neon-workroom-agent-read', algorithms: ['RS256'] });
      if (payload.sub !== subject || payload.conversationId !== conversationId) return new Response(null, { status: 404 });
      const read = payload.read;
      readOps.push(read.op);
      if (read.op === 'discover') return Response.json(grant, { headers: { 'Cache-Control': 'no-store' } });
      if (read.op === 'list' && read.grantId === grant.grantId) return Response.json([item], { headers: { 'Cache-Control': 'no-store' } });
      return new Response(null, { status: 404 });
    } catch { return new Response(null, { status: 404 }); }
  } });
  let runId = randomUUID(), live = true, ownerAllowed = true, calls = 0, interrupt = false;
  let discoveryCalls = 0;
  let retireDuringDiscovery = false, claimDiscoveryOffline = false, retireAtDispatch = false;
  const assertCurrent = () => { if (!live) throw new Error('retired'); };
  const host = {
    issuer, privateKey, endpoint: `http://127.0.0.1:${http.port}/api/workroom/agent/read`,
    readAdmission: () => ({ discordConversationId: conversationId, assertCurrent }),
    allowed: async (id: string) => id === conversationId,
    principal: async () => ({ issuer, subject, conversationId }),
  };
  type ClaimHost = NonNullable<Parameters<typeof openWorkroomAgent>[1]>;
  const claims: ClaimHost = {
    readClaimRun: () => {
      const expectedRun = runId;
      return { conversationId, guildId: '100000000000000002', parentId: '100000000000000003',
        senderId: '100000000000000004', accountId: 'default', runId: expectedRun, capability: 'neon-workroom',
        assertCurrent() { assertCurrent(); if (expectedRun !== runId) throw new Error('replaced'); } };
    },
    async canClaim(scope, check) {
      discoveryCalls++;
      check();
      if (claimDiscoveryOffline) throw new Error('private path offline');
      expect(scope).toMatchObject({ conversationId, issuer, subject, ...grant, runId });
      if (retireDuringDiscovery) runId = randomUUID();
      return ownerAllowed;
    },
    async claim(scope, input, check) {
      expect(scope).toMatchObject({ conversationId, issuer, subject, ...grant, runId });
      expect(input).toEqual({ taskId: item.id, expectedRevision: item.revision });
      if (retireAtDispatch) runId = randomUUID();
      check();
      calls++;
      if (interrupt) throw new Error('interrupted after dispatch');
      return { ...item, internalLeaseToken: 'never-return-lease-material' };
    },
  };
  const cleanup: (() => Promise<unknown>)[] = [];
  async function connect(server: Awaited<ReturnType<typeof openWorkroomAgent>>) {
    expect(server).toBeDefined();
    if (!server) throw new Error('missing MCP server');
    const client = new Client({ name: 'claim-fixture', version: '1.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    cleanup.push(() => Promise.allSettled([client.close(), server.close()]));
    await server.connect(b);
    await client.connect(a);
    return { client, async names() { return (await client.listTools()).tools.map(t => t.name).sort(); } };
  }
  const readTools = ['workroom_get_item', 'workroom_list_items'];
  const args = { taskId: item.id, expectedRevision: item.revision };
  const claim = (client: Client, input: Record<string, unknown> = args) =>
    client.callTool({ name: 'workroom_claim_item', arguments: input });
  try {
    expect(await (await connect(await openWorkroomReads({ ...host, ...{ claims } }))).names()).toEqual(readTools);
    claimDiscoveryOffline = true;
    const offline = await connect(await openWorkroomAgent(host, claims));
    expect(await offline.names()).toEqual(readTools);
    expect((await offline.client.callTool({ name: 'workroom_list_items', arguments: {} })).isError).not.toBe(true);
    claimDiscoveryOffline = false;
    ownerAllowed = false;
    expect(await (await connect(await openWorkroomAgent(host, claims))).names()).toEqual(readTools);
    ownerAllowed = true;
    const ready = await connect(await openWorkroomAgent(host, claims));
    expect(await ready.names()).toEqual(['workroom_claim_item', ...readTools]);
    expect((await claim(ready.client, { ...args, runId })).isError).toBe(true);
    expect((await claim(ready.client, { ...args, expectedRevision: 'wrong-shape' })).isError).toBe(true);
    ownerAllowed = false;
    expect((await claim(ready.client)).isError).toBe(true);
    expect(calls).toBe(0);
    const checksBeforeRead = discoveryCalls;
    claimDiscoveryOffline = true;
    expect((await ready.client.callTool({ name: 'workroom_list_items', arguments: {} })).isError).not.toBe(true);
    expect(discoveryCalls).toBe(checksBeforeRead);
    claimDiscoveryOffline = false;
    ownerAllowed = true;
    const result = await claim(ready.client);
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result)).not.toContain('never-return-lease-material');
    expect(calls).toBe(1);
    interrupt = true;
    expect((await claim(ready.client)).isError).toBe(true);
    expect(calls).toBe(2);
    interrupt = false;
    retireAtDispatch = true;
    expect((await claim(ready.client)).isError).toBe(true);
    expect(calls).toBe(2);
    retireAtDispatch = false;
    const fresh = await connect(await openWorkroomAgent(host, claims));
    retireDuringDiscovery = true;
    expect((await claim(fresh.client)).isError).toBe(true);
    expect(calls).toBe(2);
    expect(readOps.every(op => op === 'list' || op === 'discover')).toBe(true);
  } finally {
    for (const close of cleanup.reverse()) await close();
    http.stop(true);
  }
});
