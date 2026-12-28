import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { createWorkroomMcpTaskPort } from './workroom-agent-mcp-read-port';
import { advanceWorkroomTask } from './workroom-agent-tasks';

const url = process.env.WORKROOM_TEST_DATABASE_URL;
test.skipIf(!url)('worker status authority follows the assignee, not the assignment permission', async () => {
  const db = new PrismaClient({ datasourceUrl: url });
  const rollback = new Error('rollback handoff');
  try {
    await db.$transaction(async tx => {
      const owner = await tx.user.create({ data: { name: 'Handoff', email: randomUUID() + '@example.invalid' } });
      const { id: projectId } = await tx.workroomProject.create({
        data: { ownerId: owner.id, title: 'Handoff', outcome: 'Scope check' },
      });
      const issuer = randomUUID();
      const grant = async (subject: string, discordConversationId: string, canAssignTasks = false) => {
        const binding = { projectId, issuer, subject, discordConversationId };
        const { id } = await tx.workroomAgentGrant.create({
          data: {
            ...binding, canAssignTasks, canBeAssignedTasks: true,
            canUpdateTasks: true, canReadTasks: true, expiresAt: new Date(Date.now() + 60_000),
          },
        });
        return { ...binding, id };
      };
      const previous = await grant('previous', '100000000000000001', true);
      const next = await grant('next', '100000000000000002');
      const port = createWorkroomMcpTaskPort(tx);
      for (const path of ['mcp', 'advance']) {
        const task = await tx.workroomTask.create({
          data: { projectId, title: path, acceptance: 'Only current assignee advances', assigneeGrantId: previous.id },
        });
        const taskId = task.id;
        const read = () => tx.workroomTask.findUniqueOrThrow({ where: { id: taskId } });
        const assigned = await port.assign(previous, { taskId, expectedRevision: task.revision, assigneeId: next.id });
        const pending = await read();
        expect(assigned?.revision).toBe(pending.revision);
        expect(pending.revision).not.toBe(task.revision);
        expect(pending.assigneeGrantId).toBe(next.id);
        const update = (worker: typeof previous, expectedRevision: string) =>
          port.update(worker, { taskId, expectedRevision, state: 'in_progress' });
        expect(await update(previous, task.revision)).toBeNull();
        expect(await update(next, task.revision)).toBeNull();
        expect(await update(previous, pending.revision)).toBeNull();
        expect(await advanceWorkroomTask(tx, previous, projectId, taskId)).toBe(false);
        expect(await read()).toEqual(pending);
        if (path === 'mcp') expect((await update(next, pending.revision))?.state).toBe('in_progress');
        else expect(await advanceWorkroomTask(tx, next, projectId, taskId)).toBe(true);
        expect(await read()).toMatchObject({ state: 'in_progress', assigneeGrantId: next.id });
      }
      throw rollback;
    }, { timeout: 10000 });
  } catch (error) {
    if (error !== rollback) throw error;
  } finally {
    await db.$disconnect();
  }
}, 15000);
