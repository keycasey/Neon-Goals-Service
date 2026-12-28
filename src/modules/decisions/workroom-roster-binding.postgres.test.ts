import { test, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { assignTeamWorkroomItem } from './workroom-assignment';
const url = process.env.WORKROOM_ASSIGNMENT_TEST_URL;
if (url && !/^postgresql:\/\/postgres@127\.0\.0\.1:\d+\/wr_assign_test_\d+$/.test(url)) throw Error('Disposable database only');

test.skipIf(!url)('verified allocations bind one principal, roll back failures and count pre-existing project work', async () => {
  const db = new PrismaClient({ datasourceUrl: url });
  const ownerId = randomUUID(), issuer = randomUUID();
  try {
    await db.user.create({ data: { id: ownerId, name: 'Fixture', email: ownerId+'@example.invalid' } });
    const { id: teamId } = await db.goalMcpTeam.create({ data: { ownerId } });
    const enroll = (subject: string, role: 'worker' | 'orchestrator' = 'worker') =>
      db.goalMcpMember.create({ data: { teamId, issuer, subject, role } });
    const lead = await enroll('lead','orchestrator');
    await enroll('recipient');
    await enroll('unrelated');
    const expiresAt = new Date(Date.now()+120000);
    const grant = await db.goalMcpGrant.create({ data: { memberId: lead.id, tokenHash: randomUUID(), scopes: ['goals:write'], expiresAt } });
    const { id: projectId } = await db.workroomProject.create({ data: { ownerId, title: 'Release', outcome: 'QA' } });
    const projectGrant = await db.workroomAgentGrant.create({ data: { projectId, issuer, subject: 'recipient', expiresAt } });
    await db.workroomTask.create({ data: { projectId, title: 'In flight', acceptance: 'QA', points: 19,
      state: 'in_progress', assigneeGrantId: projectGrant.id } });
    const { id: goalId } = await db.goal.create({ data: { userId: ownerId, title: 'Test', description: '', type: 'action', mcpTeamId: teamId } });
    const item = (points: number) => db.decisionWorkItem.create({ data: { goalId, title: 'Review', points } });
    const first = await item(1), extra = await item(2);
    const link = (subject: string, workerId: string) => ({ issuer, subject, workerId, enrollmentVersion: 0 });
    const assign = (itemId: string, target = link('recipient','worker'), current = () => true) =>
      assignTeamWorkroomItem(db, { ownerId, teamId, grantId: grant.id, actor: link('lead','admin'), target, current },
        { itemId, workerId: target.workerId, expectedVersion: 0 });
    const links = () => db.workroomWorkerLink.findMany({ where: { ownerId } });
    expect(await assign(extra.id)).toBeNull();
    expect(await links()).toEqual([]);
    for (const stop of [2,3]) {
      let checks = 0;
      expect(await assign(first.id, undefined, () => ++checks < stop)).toBeNull();
      expect(await links()).toEqual([]);
    }
    expect(await assign(first.id)).toMatchObject({ workerId:'worker', assignmentVersion:1 });
    expect(await assign(extra.id, link('recipient','alternate'))).toBeNull();
    expect(await assign(extra.id, link('unrelated','worker'))).toBeNull();
    expect(await links()).toEqual([{ ownerId, issuer, subject:'recipient', workerId:'worker' }]);
    expect(await db.decisionWorkItem.findUnique({ where: { id:extra.id } })).toEqual(extra);
    expect(await db.workroomAgentGrant.findUnique({ where: { id:projectGrant.id } })).toEqual(projectGrant);
  } finally {
    await db.workroomTask.deleteMany({ where: { project: { ownerId } } });
    await db.workroomAgentGrant.deleteMany({ where: { project: { ownerId } } });
    await db.workroomProject.deleteMany({ where: { ownerId } });
    await db.goal.deleteMany({ where: { userId:ownerId } });
    await db.user.deleteMany({ where: { id:ownerId } });
    await db.$disconnect();
  }
}, 20000);
