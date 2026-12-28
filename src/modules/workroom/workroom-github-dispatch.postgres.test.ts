import { expect, test } from 'bun:test';
import { createHmac, randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { dispatchSyntheticGithubRequest } from './workroom-github-dispatch';

const databaseUrl = process.env.WORKROOM_TEST_DATABASE_URL;
test.skipIf(!databaseUrl)('signed push only acknowledges durable OMB receipt and retries a lost response with the same key', async () => {
  const db = new PrismaClient({ datasourceUrl: databaseUrl });
  const email = randomUUID() + '@example.invalid';
  const github = { installationId: 999, repositoryId: 441, reporterBotId: 123 };
  const bot = { id: github.reporterBotId, type: 'Bot' };
  const secret = randomUUID();
  const keys: string[] = [];
  const issueId = 10_000 + Math.floor(Math.random() * 1_000_000_000);
  const boardId = 'fixture-board';
  const threadId = 'fixture-thread';
  const publisherId = 'fixture-publisher';
  const assigneeId = 'fixture-assignee';
  const instance = 'fixture-omb';
  const raw = Buffer.from(JSON.stringify({
    action: 'opened', installation: { id: github.installationId }, repository: { id: github.repositoryId },
    sender: bot, issue: { id: issueId, number: 42, user: bot, body: 'untrusted text' },
  }));
  const makeRequest = (signature = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex')) => ({
    rawHeaders: ['Content-Type', 'application/json', 'X-GitHub-Event', 'issues', 'X-Hub-Signature-256', signature],
    body: (async function*() { yield raw; })(),
  });
  try {
    const owner = await db.user.create({ data: { name: 'Fixture', email } });
    const project = await db.workroomProject.create({ data: {
      ownerId: owner.id, title: 'Private project', outcome: 'Synthetic dispatch', repositoryId: String(github.repositoryId),
      tasks: { create: { title: 'Fixture task', acceptance: 'Synthetic receipt', issueNumber: 42 } },
    }, include: { tasks: true } });
    const deps: Parameters<typeof dispatchSyntheticGithubRequest>[1] = {
      secret, github, db, allowPrelinkedFixture: true,
      omb: { projectId: project.id, taskId: project.tasks[0].id, boardId, publisherId, assigneeId, ombInstance: instance },
      publisher: { async startThread(command) {
        keys.push(command.idempotency_key);
        expect(command.body).toMatch(/^Reference: [0-9a-f-]{36}$/);
        if (keys.length === 1) throw new Error('Simulated lost response');
        const creator = { id: publisherId };
        return { instance, result: {
          thread: { id: threadId, board_id: boardId, kind: 'task', created_by: creator,
            task: { owner: creator, for: { id: keys.length === 2 ? 'wrong-assignee' : assigneeId } } },
          message: { board_id: boardId, thread_id: threadId, author: creator, body: command.body, deleted: false, reply_to: null },
        } };
      } },
    };
    expect(await dispatchSyntheticGithubRequest(makeRequest('incorrect'), deps)).toEqual({ disposition: 'unauthorized' });
    expect(await db.workroomDeliveryReceipt.count({ where: { taskId: project.tasks[0].id } })).toBe(0);
    expect(await dispatchSyntheticGithubRequest(makeRequest(), deps)).toEqual({ disposition: 'retry' });
    expect(await dispatchSyntheticGithubRequest(makeRequest(), deps)).toEqual({ disposition: 'review' });
    const pending = await db.workroomDeliveryReceipt.findFirstOrThrow({ where: { taskId: project.tasks[0].id } });
    expect(pending.ombThreadId).toBeNull();
    expect(await dispatchSyntheticGithubRequest(makeRequest(), deps)).toEqual({ disposition: 'accepted', threadId });
    expect(await dispatchSyntheticGithubRequest(makeRequest(), deps)).toEqual({ disposition: 'accepted', threadId });
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect((await db.workroomDeliveryReceipt.findUniqueOrThrow({ where: { claimKey: pending.claimKey } })).ombThreadId).toBe(threadId);
  } finally {
    try {
      await db.$transaction([
        db.workroomDeliveryReceipt.deleteMany({ where: { task: { project: { owner: { email } } } } }),
        db.workroomTask.deleteMany({ where: { project: { owner: { email } } } }),
        db.workroomProject.deleteMany({ where: { owner: { email } } }),
        db.user.deleteMany({ where: { email } }),
      ]);
    } finally {
      await db.$disconnect();
    }
  }
}, 15000);
