import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { observeSyntheticWake } from './workroom-wake-observation';
import { createSyntheticOpenClawWake, recordSyntheticWake, SYNTHETIC_PROOF_AGENT } from './workroom-synthetic-wake';

const databaseUrl = process.env.WORKROOM_TEST_DATABASE_URL;
test.skipIf(!databaseUrl)('synthetic wake is one durable admission attempt after verified OMB receipt', async () => {
  const db = new PrismaClient({ datasourceUrl: databaseUrl });
  const email = randomUUID() + '@example.invalid';
  try {
    const owner = await db.user.create({ data: { email, name: 'Wake fixture' } });
    const project = await db.workroomProject.create({ data: {
      ownerId: owner.id, title: 'Private fixture project', outcome: 'Check wake',
      tasks: { create: { title: 'Fixture', acceptance: 'One admission' } },
    }, include: { tasks: true } });
    const binding = { projectId: project.id, taskId: project.tasks[0].id, ombInstance: 'fixture-omb',
      boardId: 'fixture-board', publisherId: 'fixture-publisher', assigneeId: 'fixture-assignee' };
    const { projectId: _, ...receiptBinding } = binding;
    const claimKey = randomUUID();
    const threadId = 'fixture-thread';
    const admissionRow = await db.workroomDeliveryReceipt.create({ data: {
      ...receiptBinding, claimKey, repositoryId: '1', issueNumber: 1, ombThreadId: threadId,
    } });
    let calls = 0;
    let fail = false;
    const fetcher = (async (url: string, init: RequestInit) => {
      calls++;
      expect(url).toBe('https://fixture-gateway.example.invalid/hooks/agent');
      expect(init.redirect).toBe('error');
      const body = JSON.parse(String(init.body));
      expect(body).toEqual({
        agentId: SYNTHETIC_PROOF_AGENT, name: 'Workroom synthetic wake proof', sessionMode: 'isolated',
        deliver: false, waitForCompletion: false,
        message: expect.stringMatching(/^Synthetic wake proof\. Reference: [a-f0-9-]{36}\. Reply WORKROOM_WAKE_PROBE_OK\. Do not use tools or perform any other action\.$/),
      });
      expect(String(init.body)).not.toContain('Private fixture project');
      if (fail) throw new Error('Lost hook response');
      expect((init.headers as Record<string, string>)['Idempotency-Key']).toBe('workroom-proof-' + admissionRow.opaqueRef);
      return Response.json({ ok: true, runId: 'fixture-run' });
    }) as typeof fetch;
    const wake = createSyntheticOpenClawWake({ origin: 'https://fixture-gateway.example.invalid',
      loadHookBearer: async () => 'a'.repeat(32) }, fetcher);
    expect(await recordSyntheticWake(db, claimKey, 'unrecorded-thread', binding, wake)).toEqual({ disposition: 'review' });
    expect(await recordSyntheticWake(db, claimKey, threadId, { ...binding, assigneeId: 'wrong' }, wake)).toEqual({ disposition: 'review' });
    expect(calls).toBe(0);
    const attempts = await Promise.all([
      recordSyntheticWake(db, claimKey, threadId, binding, wake),
      recordSyntheticWake(db, claimKey, threadId, binding, wake),
    ]);
    expect(attempts.some(attempt => attempt.disposition === 'admitted')).toBe(true);
    expect(await recordSyntheticWake(db, claimKey, threadId, binding, wake)).toEqual({ disposition: 'admitted', runId: 'fixture-run' });
    expect(calls).toBe(1);

    const lost = randomUUID();
    await db.workroomDeliveryReceipt.create({ data: {
      ...receiptBinding, claimKey: lost, repositoryId: '1', issueNumber: 2, ombThreadId: 'other-thread',
    } });
    fail = true;
    expect(await recordSyntheticWake(db, lost, 'other-thread', binding, wake)).toEqual({ disposition: 'review' });
    expect(await recordSyntheticWake(db, lost, 'other-thread', binding, wake)).toEqual({ disposition: 'review' });
    expect((await db.workroomDeliveryReceipt.findUniqueOrThrow({ where: { claimKey: lost } })).wakeRunId).toBeNull();
    expect(calls).toBe(2);
    let reads = 0;
    const observer = {
      wakeRoute: wake.route,
      async waitForRun(params: { runId: string; timeoutMs: number }) {
        reads++;
        expect(params).toEqual({ runId: 'fixture-run', timeoutMs: 3000 });
        if (reads === 1) return { runId: 'fixture-run', status: 'timeout' };
        if (reads === 2) return { runId: 'other-run', status: 'ok', endedAt: Date.now() };
        return { runId: 'fixture-run', status: 'ok', endedAt: Date.now(), providerStarted: true };
      },
    };
    expect(await observeSyntheticWake(db, lost, observer)).toEqual({ disposition: 'review' });
    expect(await observeSyntheticWake(db, claimKey, { ...observer, wakeRoute: 'other-route' })).toEqual({ disposition: 'review' });
    expect(reads).toBe(0);
    expect(await observeSyntheticWake(db, claimKey, observer)).toEqual({ disposition: 'pending' });
    expect(await observeSyntheticWake(db, claimKey, observer)).toEqual({ disposition: 'review' });
    const terminal = await observeSyntheticWake(db, claimKey, observer);
    expect(terminal).toMatchObject({ disposition: 'terminal', runId: 'fixture-run', status: 'ok', providerStarted: true });
    expect(await observeSyntheticWake(db, claimKey, observer)).toEqual(terminal);
    expect(reads).toBe(3);
    expect(calls).toBe(2);

  } finally {
    await db.$transaction([
      db.workroomDeliveryReceipt.deleteMany({ where: { task: { project: { owner: { email } } } } }),
      db.workroomTask.deleteMany({ where: { project: { owner: { email } } } }),
      db.workroomProject.deleteMany({ where: { owner: { email } } }),
      db.user.deleteMany({ where: { email } }),
    ]);
    await db.$disconnect();
  }
}, 15000);
