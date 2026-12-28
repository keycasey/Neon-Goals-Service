import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { advanceWorkroomTask } from './workroom-agent-tasks';

const databaseUrl = process.env.WORKROOM_TEST_DATABASE_URL;

test.skipIf(!databaseUrl)('task writes require a live grant for the verified issuer, subject and exact project', async () => {
  const db = new PrismaClient({ datasourceUrl: databaseUrl });
  const rollback = new Error('Rollback Workroom grant fixtures');
  try {
    await db.$transaction(async tx => {
      const principal = { issuer: 'fixture-issuer', subject: 'fixture-conversation' };
      const owner = await tx.user.create({ data: { name: 'Grant fixture', email: randomUUID() + '@example.invalid' } });
      const makeProject = () => tx.workroomProject.create({
        data: {
          ownerId: owner.id, title: 'Fixture', outcome: 'Exercise project authorization',
          tasks: { create: [{ title: 'Allowed when granted', acceptance: 'Advance once' }, { title: 'Remain pending', acceptance: 'Denied after revocation' }] },
        },
        include: { tasks: true },
      });
      const a = await makeProject();
      const b = await makeProject();
      const task = a.tasks[0].id;
      const grant = await tx.workroomAgentGrant.create({
        data: { ...principal, projectId: a.id, expiresAt: new Date(Date.now() + 60_000) },
      });
      expect(await advanceWorkroomTask(tx, principal, a.id, task)).toBe(false);
      await tx.workroomAgentGrant.update({ where: { id: grant.id }, data: { canUpdateTasks: true } });
      expect(await advanceWorkroomTask(tx, { ...principal, issuer: 'another-issuer' }, a.id, task)).toBe(false);
      expect(await advanceWorkroomTask(tx, { ...principal, subject: 'another-conversation' }, a.id, task)).toBe(false);
      expect(await advanceWorkroomTask(tx, principal, b.id, b.tasks[0].id)).toBe(false);
      expect(await advanceWorkroomTask(tx, principal, a.id, b.tasks[0].id)).toBe(false);
      await tx.workroomAgentGrant.update({ where: { id: grant.id }, data: { expiresAt: new Date(0) } });
      expect(await advanceWorkroomTask(tx, principal, a.id, task)).toBe(false);
      await tx.workroomAgentGrant.update({ where: { id: grant.id }, data: { expiresAt: new Date(Date.now() + 60_000) } });
      expect(await advanceWorkroomTask(tx, principal, a.id, task)).toBe(true);
      expect(await advanceWorkroomTask(tx, principal, a.id, task)).toBe(false);
      await tx.workroomAgentGrant.update({ where: { id: grant.id }, data: { revokedAt: new Date() } });
      expect(await advanceWorkroomTask(tx, principal, a.id, a.tasks[1].id)).toBe(false);
      const forbidden = await tx.workroomTask.findMany({ where: { id: { in: [a.tasks[1].id, b.tasks[0].id] } } });
      expect(forbidden.map(row => row.state)).toEqual(['pending', 'pending']);
      throw rollback;
    }, { timeout: 10000 });
  } catch (error) {
    if (error !== rollback) throw error;
  } finally {
    await db.$disconnect();
  }
}, 15000);
