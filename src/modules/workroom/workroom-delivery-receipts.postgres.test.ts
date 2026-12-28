import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { recordWorkroomOmbReceipt, reserveWorkroomDelivery } from './workroom-delivery-receipts';

const databaseUrl = process.env.WORKROOM_TEST_DATABASE_URL;
test.skipIf(!databaseUrl)('delivery receipts pin OMB identity, recover with one opaque key and bound retries', async () => {
  const db = new PrismaClient({ datasourceUrl: databaseUrl });
  const email = randomUUID() + '@example.invalid';
  const repositoryId = 12345;
  const issueNumber = 23;
  const issue = {
    kind: 'synthetic-issue-opened' as const, repositoryId, issueNumber,
    claimKey: 'fixture:' + randomUUID(),
  };
  try {
    const owner = await db.user.create({ data: { name: 'Receipt fixture', email } });
    const project = await db.workroomProject.create({ data: {
      ownerId: owner.id, title: 'Private fixture title', outcome: 'Private effect',
      repositoryId: String(repositoryId), tasks: { create: { title: 'Private test', acceptance: 'Private result', issueNumber } },
    }, include: { tasks: true } });
    const binding = { projectId: project.id, taskId: project.tasks[0].id, ombInstance: 'fixture-instance',
      boardId: 'fixture-board', publisherId: 'fixture-publisher', assigneeId: 'fixture-assignee' };
    expect(await reserveWorkroomDelivery(db, { ...issue, issueNumber: 24 }, binding)).toEqual({ disposition: 'review' });

    const [first, concurrent] = await Promise.all([
      reserveWorkroomDelivery(db, issue, binding), reserveWorkroomDelivery(db, issue, binding),
    ]);
    expect(first.disposition).toBe('publish');
    expect(concurrent).toEqual(first);
    if (first.disposition !== 'publish') throw new Error('Expected publication command');
    expect(first.command.body).toMatch(/^Reference: [0-9a-f-]{36}$/);
    expect(first.command.body).not.toContain(project.id);
    expect(first.command.body).not.toContain('Private');
    for (const altered of [
      { ...binding, boardId: 'other-board' }, { ...binding, assigneeId: 'other-assignee' },
      { ...binding, publisherId: 'other-publisher' }, { ...binding, ombInstance: 'other-instance' },
      { ...binding, projectId: 'other-project' },
    ]) expect(await reserveWorkroomDelivery(db, issue, altered)).toEqual({ disposition: 'review' });

    // Simulates OMB accepting an earlier call whose response was lost.
    expect(await reserveWorkroomDelivery(db, issue, binding)).toEqual(first);
    expect(await reserveWorkroomDelivery(db, issue, binding)).toEqual({ disposition: 'review' });
    const receipt = { idempotencyKey: first.command.idempotency_key, instance: binding.ombInstance,
      boardId: binding.boardId, publisherId: binding.publisherId, threadId: 'fixture-omb-thread' };
    expect(await recordWorkroomOmbReceipt(db, issue.claimKey, { ...receipt, boardId: 'other-board' })).toBe(false);
    expect(await recordWorkroomOmbReceipt(db, issue.claimKey, receipt)).toBe(true);
    expect(await recordWorkroomOmbReceipt(db, issue.claimKey, receipt)).toBe(true);
    expect(await recordWorkroomOmbReceipt(db, issue.claimKey, { ...receipt, threadId: 'different-thread' })).toBe(false);
    expect(await reserveWorkroomDelivery(db, issue, binding)).toEqual({ disposition: 'accepted', threadId: receipt.threadId });

    const oldIssue = { ...issue, claimKey: 'fixture:' + randomUUID() };
    expect((await reserveWorkroomDelivery(db, oldIssue, binding)).disposition).toBe('publish');
    await db.workroomDeliveryReceipt.update({ where: { claimKey: oldIssue.claimKey }, data: { receivedAt: new Date(0) } });
    expect(await reserveWorkroomDelivery(db, oldIssue, binding)).toEqual({ disposition: 'review' });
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
