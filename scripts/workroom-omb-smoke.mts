import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { resolveWorkroomClaimTarget } from '../src/modules/workroom/workroom-agent-mcp-claim-target';
import { createDiscordWorkroomMcp } from '../src/modules/workroom/workroom-agent-mcp-host';
import { createPersistedDiscordWorkroomMcpPolicyResolver } from '../src/modules/workroom/workroom-agent-mcp-policy';
import { createWorkroomMcpTaskPort } from '../src/modules/workroom/workroom-agent-mcp-read-port';
import { withWorkroomClaimPort } from '../src/modules/workroom/workroom-agent-mcp-claim-port';
import type { dispatchSyntheticGithubRequest } from '../src/modules/workroom/workroom-github-dispatch';
import { createSyntheticGithubWebhookHandler, SYNTHETIC_GITHUB_WEBHOOK_PATH } from '../src/modules/workroom/workroom-github-http';
import { createLoopbackWorkroomOmbPublisherFixture } from '../src/modules/workroom/workroom-omb-publisher';
import { reportSyntheticGithubIssue } from '../src/modules/workroom/workroom-github-reporter';
import { WorkroomProvisioningController } from '../src/modules/workroom/workroom-provisioning.controller';
async function main() {
  const databaseUrl = process.env.WORKROOM_TEST_DATABASE_URL;
  const ombSource = process.env.WORKROOM_OMB_SOURCE;
  if (!databaseUrl || !ombSource) throw new Error('Set WORKROOM_TEST_DATABASE_URL and WORKROOM_OMB_SOURCE for the standalone smoke');
  const target = new URL(databaseUrl);
  if (target.protocol !== 'postgresql:' || target.hostname !== '127.0.0.1' || target.pathname !== '/workroom_smoke') {
    throw new Error('Requires a disposable loopback database named workroom_smoke');
  }
  const browserDir = process.env.WORKROOM_BROWSER_OBSERVATIONS;
  const browser = browserDir ? {
    baseline: JSON.parse(readFileSync(join(browserDir, 'baseline.json'), 'utf8')),
    defect: JSON.parse(readFileSync(join(browserDir, 'defect.json'), 'utf8')),
  } : undefined;
  if (browser) {
    assert.equal(browser.baseline.result, 'passed');
    assert.equal(browser.defect.result, 'known-defect');
    assert.equal(browser.baseline.privateReads, 0);
    assert.equal(browser.defect.privateReads, 0);
    assert.notEqual(browser.baseline.releaseCommit, browser.defect.releaseCommit);
    assert.match(browser.baseline.entrySha256, /^[0-9a-f]{64}$/);
    assert.match(browser.defect.entrySha256, /^[0-9a-f]{64}$/);
    assert.notEqual(browser.baseline.entrySha256, browser.defect.entrySha256);
    assert.equal(browser.defect.report.affectedVersion, browser.defect.releaseCommit);
  }
  const fromOmb = (filename: string) => import(pathToFileURL(resolve(ombSource, filename)).href);
  const [{ freePort, human }, { loadConfig }, { startServer },
    { createNamedBoard, createAgent, addAgentToBoard, mintToken },
    { createAgentToken }, { createInvite, redeemInvite }, { listThreads }, { claimTask, updateTask }] = await Promise.all([
    fromOmb('implementations/node/test/helpers.ts'),
    fromOmb('implementations/node/src/config.ts'), fromOmb('implementations/node/src/main.ts'),
    fromOmb('packages/core/src/domain/boards.ts'), fromOmb('packages/core/src/domain/tokens.ts'),
    fromOmb('packages/core/src/domain/invites.ts'),
    fromOmb('packages/core/src/domain/conversation.ts'), fromOmb('packages/core/src/domain/tasks.ts'),
  ]);
  const port = await freePort();
  const origin = 'http://127.0.0.1:' + port;
  const running = await startServer(loadConfig({
    OMB_TEST_MODE: '1', OMB_HOST: '127.0.0.1', OMB_PORT: String(port), OMB_PUBLIC_URL: origin,
    OMB_DATA_DIR: mkdtempSync(join(tmpdir(), 'workroom-omb-fixture-')), OMB_AUTH_PROVIDERS: 'email',
  }), { features: {} });
  const ctx = running.ctx;
  const db = new PrismaClient({ datasourceUrl: databaseUrl });
  const email = randomUUID() + '@example.invalid';
  const github = { installationId: 801, repositoryId: 802, reporterBotId: 803 };
  const secret = randomUUID();
  const bot = { id: github.reporterBotId, type: 'Bot' };
  const issueId = 800_000_000 + Math.floor(Math.random() * 100_000_000);
  const eventBody = (body?: string) => Buffer.from(JSON.stringify({ action: 'opened',
    installation: { id: github.installationId }, repository: { id: github.repositoryId }, sender: bot,
    issue: { id: issueId, number: 5, user: bot, ...(body !== undefined ? { body } : {}) },
  }));
  const sign = (bytes: Uint8Array) => 'sha256=' + createHmac('sha256', secret).update(bytes).digest('hex');
  const raw = eventBody();
  const signature = sign(raw);
  let http: Server | undefined;
  try {
    const boardOwner = human(ctx, 'owner@fixture.invalid', 'Fixture board owner');
    const worker = human(ctx, 'worker@fixture.invalid', 'Fixture worker');
    const board = createNamedBoard(ctx, boardOwner, 'Private Workroom fixture');
    const publisher = createAgent(ctx, boardOwner, 'Fixture publisher');
    addAgentToBoard(ctx, boardOwner, board.id, publisher.id, 'contributor');
    redeemInvite(ctx, worker, createInvite(ctx, boardOwner, board.id, { audience: 'link', role: 'contributor' }).url!);
    const scoped = createAgentToken(ctx, boardOwner, publisher.id, { boards: [board.id], expires_in_seconds: 300 }).token;
    const unscoped = mintToken(ctx, publisher.id, 'agent', 'fixture-unscoped').token;
    const ownerToken = mintToken(ctx, boardOwner.id, 'personal', 'fixture-owner').token;
    const readOnly = createAgentToken(ctx, boardOwner, publisher.id,
      { boards: [board.id], can: ['read'], expires_in_seconds: 300 }).token;
    const publisherFor = (bearer: string) => createLoopbackWorkroomOmbPublisherFixture({
      origin, boardId: board.id, publisherId: publisher.id, assigneeId: worker.id, loadBearer: async () => bearer,
    });
    const opaque = randomUUID();
    const probe = { board_id: board.id, title: 'Synthetic maintenance verification', body: `Reference: ${opaque}`,
      task: true, for: worker.id, idempotency_key: `workroom-${opaque}` } as const;
    for (const token of [ownerToken, unscoped, readOnly]) {
      await assert.rejects(publisherFor(token).startThread(probe, AbortSignal.timeout(2500)));
    }
    assert.equal(listThreads(ctx, boardOwner, board.id, {}).threads.length, 0);
    const trustedPublisher = publisherFor(scoped);
    const owner = await db.user.create({ data: { name: 'Fixture', email } });
    const provisioner = new WorkroomProvisioningController({ get: () => 'true' } as never, db as never);
    const provisioned = await provisioner.provision(owner.id, {
      title: 'Private fixture', outcome: 'Synthetic receipt', repositoryId: String(github.repositoryId),
      sourceUrl: 'https://discord.com/channels/123456789012345678/123456789012345679/123456789012345680',
      tasks: [{ title: 'Synthetic task', acceptance: 'Observe one task', ...(browser ? {} : { issueNumber: 5 }) }],
    });
    const project = await db.workroomProject.findUniqueOrThrow({
      where: { id: provisioned.id }, include: { tasks: true },
    });
    let calls = 0;
    const deps: Parameters<typeof dispatchSyntheticGithubRequest>[1] = {
      db, github, secret, ...(browser ? {} : { allowPrelinkedFixture: true as const }), omb: { projectId: project.id, taskId: project.tasks[0].id,
        ombInstance: origin, boardId: board.id, publisherId: publisher.id, assigneeId: worker.id },
      publisher: { async startThread(command, signal) {
        const result = await trustedPublisher.startThread(command, signal);
        if (++calls === 1) throw new Error('Discard first response after committed OMB write');
        return result;
      } },
    };
    http = createServer({ requestTimeout: 4000, headersTimeout: 3000 }, createSyntheticGithubWebhookHandler(deps));
    const server = http;
    await new Promise<void>((accept, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', accept);
    });
    const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + SYNTHETIC_GITHUB_WEBHOOK_PATH;
    const push = async (providedSignature = signature, body = raw, event = 'issues') => {
      const reply = await fetch(endpoint, { method: 'POST', body,
        headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': event, 'X-Hub-Signature-256': providedSignature } });
      assert.equal(await reply.text(), '');
      assert.equal(reply.headers.get('cache-control'), 'no-store');
      return reply.status;
    };
    const get = await fetch(endpoint);
    assert.equal(get.status, 405);
    assert.equal(get.headers.get('allow'), 'POST');
    const slowClosed = await new Promise<string>((accept, reject) => {
      const slow = httpRequest(endpoint, { method: 'POST', headers: {
        'Content-Type': 'application/json', 'Content-Length': raw.length,
        'X-GitHub-Event': 'issues', 'X-Hub-Signature-256': signature,
      } });
      const fail = setTimeout(() => {
        slow.destroy();
        reject(new Error('Slow upload was not closed before the server timeout'));
      }, 3500);
      slow.once('response', response => {
        response.resume();
        clearTimeout(fail);
        reject(new Error('Incomplete upload unexpectedly received an HTTP response'));
      });
      slow.once('error', (error: NodeJS.ErrnoException) => {
        clearTimeout(fail);
        accept(error.code ?? '');
      });
      slow.write(raw.subarray(0, 1));
    });
    assert.equal(slowClosed, 'ECONNRESET');
    assert.equal(await push('malformed'), 401);
    assert.equal(await push(signature, Buffer.alloc(256 * 1024 + 1)), 413);
    assert.equal(await push(signature, raw, 'issue_comment'), 204);
    assert.equal(calls, 0);
    let signedEvent = raw;
    if (browser) {
      const selectedTask = project.tasks[0].id;
      assert.equal(project.tasks[0].issueNumber, null);
      const repositorySlug = 'fixture-org/workroom-smoke';
      const apiUrl = 'https://api.github.com/repos/' + repositorySlug;
      let creates = 0;
      let earlyStatus: number | undefined;
      let linkedBeforeResponse: number | null | undefined;
      const simulatedGithub = (async (url: string, init: RequestInit = {}) => {
        if (!init.method) {
          assert.equal(url, apiUrl);
          return Response.json({ id: github.repositoryId, full_name: repositorySlug, archived: false, has_issues: true });
        }
        assert.equal(init.method, 'POST');
        assert.equal(url, apiUrl + '/issues');
        assert.equal(++creates, 1);
        const report = JSON.parse(String(init.body));
        assert.match(report.body, /<!-- workroom-submission:[a-f0-9-]{36} -->/);
        assert.ok(report.body.includes(browser.defect.releaseCommit));
        assert.ok(!report.body.includes(browser.defect.report.eventId));
        signedEvent = eventBody(report.body);
        earlyStatus = await push(sign(signedEvent), signedEvent);
        linkedBeforeResponse = (await db.workroomTask.findUniqueOrThrow({ where: { id: selectedTask } })).issueNumber;
        return Response.json({ number: 5, html_url: 'https://github.com/' + repositorySlug + '/issues/5', user: bot }, { status: 201 });
      }) as typeof fetch;
      const report = () => reportSyntheticGithubIssue(browser.defect.report, {
        mode: 'public-synthetic-smoke', repositoryId: String(github.repositoryId), releaseCommit: browser.defect.releaseCommit,
        check: 'public-sample-render', reporterAlias: 'workroom-release-smoke',
      }, false, { db, task: { projectId: project.id, taskId: selectedTask }, repositorySlug,
        reporterBotId: github.reporterBotId, loadInstallationBearer: async () => 'ghs_' + 'a'.repeat(32),
      }, simulatedGithub);
      assert.deepEqual(await report(), { disposition: 'linked', issueNumber: 5 });
      assert.equal(earlyStatus, 503);
      assert.equal(linkedBeforeResponse, 5);
      assert.deepEqual(await report(), { disposition: 'linked', issueNumber: 5 });
      assert.equal(creates, 1);
    } else {
      assert.equal(await push(), 503);
    }
    assert.equal(await push(sign(signedEvent), signedEvent), 202);
    assert.equal(await push(sign(signedEvent), signedEvent), 202);
    assert.equal(calls, 2);
    const receipt = await db.workroomDeliveryReceipt.findFirstOrThrow({ where: { taskId: project.tasks[0].id } });
    if (!receipt.ombThreadId) throw new Error('No verified thread');
    const threadId = receipt.ombThreadId;
    assert.equal(listThreads(ctx, boardOwner, board.id, {}).threads.length, 1);
    // Test-only host admission and token custody; real PostgreSQL scope and
    // task revision, with a real disposable OMB domain lease.
    const binding = { issuer: 'fixture-host', subject: 'fixture-worker', projectId: project.id };
    const task = await db.workroomTask.findUniqueOrThrow({ where: { id: project.tasks[0].id } });
    const route = { instance: origin, boardId: board.id, publisherId: publisher.id, assigneeId: worker.id };
    const grant = await db.workroomAgentGrant.create({
      data: { ...binding, canUpdateTasks: true, canReadTasks: true, canAssignTasks: true, canBeAssignedTasks: true, expiresAt: new Date(Date.now() + 60_000) },
    });
    let first: Awaited<ReturnType<typeof claimTask>> | undefined;
    let leaseCalls = 0;
    let current = true;
    let reserved = false;
    let beforeTransport: (() => Promise<unknown>) | undefined;
    const assertCurrent = () => {
      if (!current) throw new Error('Fixture run is no longer current');
    };
    const port = withWorkroomClaimPort(createWorkroomMcpTaskPort(db), db, route, assertCurrent, {
      async acquire(approvedThread, check) {
        // The production owner supplies this broker. Fixture only, one pinned
        // route and thread. Retain the reservation while the lease is held.
        if (reserved) return false;
        reserved = true;
        try {
          await beforeTransport?.();
          await check();
        } catch {
          reserved = false; // No outbound call has started.
          return false;
        }
        leaseCalls++;
        first = await claimTask(ctx, worker, { thread_id: approvedThread });
        return true;
      },
    });
    const conversationId = '123456789012345678';
    const resolvePolicy = createPersistedDiscordWorkroomMcpPolicyResolver(
      db, binding.issuer, async id => id === conversationId ? ['list', 'get', 'claim', 'update', 'assign'] : undefined,
    );
    assert.equal(await resolvePolicy(conversationId), undefined);
    await db.workroomAgentGrant.update({ where: { id: grant.id }, data: { discordConversationId: conversationId } });
    assert.equal(await createPersistedDiscordWorkroomMcpPolicyResolver(db, 'wrong-issuer', async () => ['list'])(conversationId), undefined);
    assert.equal(await createPersistedDiscordWorkroomMcpPolicyResolver(db, binding.issuer, async () => undefined)(conversationId), undefined);
    await assert.rejects(db.workroomAgentGrant.create({ data: {
      ...binding, subject: 'conflicting-principal', discordConversationId: conversationId, expiresAt: new Date(Date.now() + 60_000),
    } }), { code: 'P2002' });
    const initial = await resolvePolicy(conversationId);
    assert.deepEqual(initial?.operations, ['list', 'get', 'update', 'assign']);
    await db.workroomAgentGrant.update({ where: { id: grant.id }, data: { canClaimTasks: true } });

    const mcp = await createDiscordWorkroomMcp(
      () => ({ discordConversationId: conversationId, assertCurrent }),
      resolvePolicy,
      port,
    );
    assert.ok(mcp);
    const client = new Client({ name: 'workroom-lease-smoke', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await mcp.connect(serverTransport);
      await client.connect(clientTransport);
      assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), [
        'workroom_assign_item', 'workroom_claim_item', 'workroom_get_item',
        'workroom_list_items', 'workroom_update_item',
      ]);
      const list = () => client.callTool({ name: 'workroom_list_items', arguments: {} });
      const get = () => client.callTool({ name: 'workroom_get_item', arguments: { taskId: task.id } });
      const listing = await list();
      assert.notEqual(listing.isError, true);
      const summaries = (listing.structuredContent as { items: Record<string, unknown>[] }).items;
      assert.ok(summaries.some(item => item.id === task.id && item.revision === task.revision));
      assert.ok(summaries.every(item => !('acceptance' in item)));
      const detail = ((await get()).structuredContent as { item: Record<string, unknown> }).item;
      assert.equal(detail.acceptance, task.acceptance);
      assert.equal(detail.revision, task.revision);
      const claim = (taskId: string, expectedRevision = task.revision) =>
        client.callTool({ name: 'workroom_claim_item', arguments: { taskId, expectedRevision } });
      await db.workroomAgentGrant.update({ where: { id: grant.id }, data: { canClaimTasks: false } });
      assert.equal((await claim(task.id)).isError, true);
      await db.workroomAgentGrant.update({ where: { id: grant.id }, data: { canClaimTasks: true } });
      assert.equal((await claim('unlinked-task')).isError, true);
      assert.equal((await claim(task.id, randomUUID())).isError, true);
      const input = { taskId: task.id, expectedRevision: task.revision };
      assert.equal(await resolveWorkroomClaimTarget(db, binding, input, { ...route, boardId: 'wrong-board' }), null);
      assert.equal(await resolveWorkroomClaimTarget(db, binding, input, { ...route, assigneeId: 'wrong-assignee' }), null);
      const duplicate = await db.workroomDeliveryReceipt.create({ data: {
        claimKey: randomUUID(), taskId: task.id, repositoryId: receipt.repositoryId,
        issueNumber: receipt.issueNumber, ombInstance: route.instance, boardId: route.boardId,
        publisherId: route.publisherId, assigneeId: route.assigneeId, attempts: 1, ombThreadId: 'ambiguous',
      } });
      assert.equal((await claim(task.id)).isError, true);
      await db.workroomDeliveryReceipt.delete({ where: { claimKey: duplicate.claimKey } });
      assert.equal((await claim(task.id, 'stale')).isError, true);
      assert.equal(leaseCalls, 0);
      beforeTransport = () => db.workroomAgentGrant.update({ where: { id: grant.id }, data: { revokedAt: new Date() } });
      assert.equal((await claim(task.id)).isError, true);
      assert.equal(leaseCalls, 0);
      await db.workroomAgentGrant.update({ where: { id: grant.id }, data: { revokedAt: null } });
      beforeTransport = undefined;
      const claims = await Promise.all([claim(task.id), claim(task.id)]);
      assert.equal(claims.filter(result => result.isError === true).length, 1);
      const response = claims.find(result => result.isError !== true)!;
      assert.notEqual(response.isError, true);
      assert.ok(!JSON.stringify(response).includes(threadId));
      assert.equal(leaseCalls, 1);
      assert.ok(first?.claim.token);
      assert.ok(!JSON.stringify(response).includes(first.claim.token));
      const assigned = await client.callTool({ name: 'workroom_assign_item', arguments: {
        ...input, assigneeId: grant.id,
      } });
      assert.notEqual(assigned.isError, true);
      const assignment = (assigned.structuredContent as { item: Record<string, unknown> }).item;
      assert.equal(assignment.assigneeId, grant.id);
      assert.equal(typeof assignment.revision, 'string');
      assert.notEqual(assignment.revision, task.revision);
      const advance = (expectedRevision: string) => client.callTool({ name: 'workroom_update_item', arguments: {
        taskId: task.id, expectedRevision, state: 'in_progress',
      } });
      assert.equal((await advance(task.revision)).isError, true);
      const advanced = await advance(assignment.revision as string);
      assert.notEqual(advanced.isError, true);
      const updated = (advanced.structuredContent as { item: Record<string, unknown> }).item;
      assert.equal(updated.state, 'in_progress');
      assert.notEqual(updated.revision, assignment.revision);
      assert.deepEqual(await db.workroomTask.findUnique({ where: { id: task.id },
        select: { state: true, revision: true, assigneeGrantId: true } }),
        { state: 'in_progress', revision: updated.revision, assigneeGrantId: grant.id });
      await db.workroomAgentGrant.update({ where: { id: grant.id }, data: { revokedAt: new Date() } });
      assert.equal((await claim(task.id, updated.revision as string)).isError, true);
      assert.equal((await list()).isError, true);
      await db.workroomAgentGrant.update({ where: { id: grant.id }, data: { revokedAt: null } });
      const pinnedBinding = { ...binding, discordConversationId: conversationId };
      const claimInput = { taskId: task.id, expectedRevision: updated.revision as string };
      assert.ok(await port.get(pinnedBinding, { taskId: task.id }));
      assert.ok(await resolveWorkroomClaimTarget(db, pinnedBinding, claimInput, route));
      await db.workroomAgentGrant.update({ where: { id: grant.id }, data: { discordConversationId: null } });
      // Bypass only the fixture discovery callback, simulating an already
      // approved operation reaching its service after the binding vanished.
      assert.equal(await port.get(pinnedBinding, { taskId: task.id }), null);
      await assert.rejects(port.list(pinnedBinding, { limit: 1 }));
      assert.equal(await resolveWorkroomClaimTarget(db, pinnedBinding, claimInput, route), null);
      assert.equal((await list()).isError, true);
      assert.equal(leaseCalls, 1);
      current = false;
      assert.equal((await claim(task.id)).isError, true);
      assert.equal(leaseCalls, 1);
    } finally {
      await Promise.allSettled([client.close(), mcp.close()]);
    }
    assert.ok(first);
    const later = Date.parse(first.claim.until) + 1000;
    ctx.now = () => new Date(later);
    const recovered = await claimTask(ctx, worker, { thread_id: threadId });
    assert.ok(recovered.claim.epoch > first.claim.epoch);
    assert.throws(() => updateTask(ctx, worker, threadId, { action: 'complete', token: first.claim.token }),
      error => (error as { code?: string }).code === 'claim_lost');
    if (browser) console.log('PASS: Chromium report -> one simulated GitHub issue; task linked before create response');
    console.log('PASS: One MCP client discovers and exercises list, get, claim, assign and advance via live fixture grants; revocation and stale revisions are denied.');
    console.log('PASS: Claim uses the persisted OMB thread; unlinked tasks and overlapping claims are denied; lease token stays host-side');
    console.log('PASS: loopback HTTP signed synthetic webhook -> durable Postgres receipt -> authenticated OMB HTTP task; lost response replay creates one task; expired lease recovers and stale token is denied');
  } finally {
    try {
      if (http?.listening) await new Promise<void>((accept, reject) => http!.close(error => error ? reject(error) : accept()));
      await db.$transaction([
        db.workroomDeliveryReceipt.deleteMany({ where: { task: { project: { owner: { email } } } } }),
        db.workroomIssueSubmission.deleteMany({ where: { task: { project: { owner: { email } } } } }),
        db.workroomTask.deleteMany({ where: { project: { owner: { email } } } }),
        db.workroomAgentGrant.deleteMany({ where: { project: { owner: { email } } } }),
        db.workroomProject.deleteMany({ where: { owner: { email } } }),
        db.user.deleteMany({ where: { email } }),
      ]);
    } finally {
      await Promise.all([db.$disconnect(), running.stop()]);
    }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
