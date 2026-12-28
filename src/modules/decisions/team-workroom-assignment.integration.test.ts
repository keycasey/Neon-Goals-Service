import { test, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { assignTeamWorkroomItem } from './workroom-assignment';

const url = process.env.WORKROOM_ASSIGNMENT_TEST_URL;
if (url && !/^postgresql:\/\/postgres@127\.0\.0\.1:\d+\/wr_assign_test_\d+$/.test(url)) throw new Error('Disposable database only');

test.skipIf(!url)('team assignment checks both work and parent scope, live grants and host continuity', async () => {
  const db = new PrismaClient({ datasourceUrl: url });
  const ownerId = randomUUID();
  try {
    await db.user.create({ data: { id: ownerId, name: 'Fixture', email: ownerId + '@example.invalid' } });
    const team = await db.goalMcpTeam.create({ data: { ownerId } });
    const other = await db.goalMcpTeam.create({ data: { ownerId } });
    async function enroll(workerId: string, teamId = team.id, role: 'worker' | 'orchestrator' = 'worker') {
      const actor = { issuer: 'fixture', subject: 'principal-' + workerId, workerId, enrollmentVersion: 0 };
      const member = await db.goalMcpMember.create({ data: { teamId, role, issuer: actor.issuer, subject: actor.subject } });
      const grant = await db.goalMcpGrant.create({ data: { memberId: member.id, scopes: ['goals:write'],
        tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 60000) } });
      return { actor, member, grantId: grant.id, teamId, ownerId, current: () => true };
    }
    const a = await enroll('a'), b = await enroll('b'), admin = await enroll('admin', team.id, 'orchestrator');
    const outsider = await enroll('outside', other.id, 'orchestrator');
    const goal = await db.goal.create({ data: { userId: ownerId, title: 'Review', description: '', type: 'action', mcpTeamId: team.id } });
    const item = await db.decisionWorkItem.create({ data: { goalId: goal.id, title: 'Test', points: 4 } });
    const change = (caller: typeof a, target: typeof a | null, expectedVersion = 0) =>
      assignTeamWorkroomItem(db, { ...caller, target: target?.actor ?? null },
        { itemId: item.id, workerId: target?.actor.workerId ?? null, expectedVersion });
    expect(await change(outsider, outsider)).toBeNull();
    expect(await change(admin, outsider)).toBeNull();
    expect(await change(a, b)).toBeNull();
    expect(await change({ ...a, grantId: admin.grantId }, a)).toBeNull();
    expect(await change({ ...a, current: () => false }, a)).toBeNull();
    let count = 0;
    expect(await change({ ...a, current: () => ++count < 3 }, a)).toBeNull();
    expect(count).toBe(3);
    expect(await change(a, a)).toMatchObject({ assignmentVersion: 1 });
    expect(await change(b, b, 1)).toBeNull();
    expect(await change(b, null, 1)).toBeNull();
    expect(await change(a, null, 1)).toMatchObject({ assignmentVersion: 2 });
    await db.goal.update({ where: { id: goal.id }, data: { mcpAssigneeId: b.member.id } });
    expect(await change(a, a, 2)).toBeNull();
    expect(await change(admin, a, 2)).toBeNull();
    expect(await change(admin, b, 2)).toMatchObject({ assignmentVersion: 3 });
    await db.goal.update({ where: { id: goal.id }, data: { mcpAssigneeId: null } });
    expect(await change(admin, a, 3)).toMatchObject({ assignmentVersion: 4 });
    expect(await change(b, null, 4)).toBeNull();
    await db.goal.update({ where: { id: goal.id }, data: { mcpTeamId: null } });
    expect(await change(admin, null, 4)).toBeNull();
    await db.goal.update({ where: { id: goal.id }, data: { mcpTeamId: team.id } });
    await db.goalMcpGrant.update({ where: { id: a.grantId }, data: { expiresAt: new Date(0) } });
    expect(await change(a, null, 4)).toBeNull();
    await db.goalMcpGrant.update({ where: { id: a.grantId }, data: { expiresAt: new Date(Date.now() + 60000) } });
    await db.goalMcpMember.update({ where: { id: b.member.id }, data: { revokedAt: new Date() } });
    expect(await change(admin, b, 4)).toBeNull();
    await db.goalMcpMember.update({ where: { id: b.member.id }, data: { revokedAt: null, enrollmentVersion: 1 } });
    expect(await change(admin, b, 4)).toBeNull();
    expect(await change({ ...b, actor: { ...b.actor, enrollmentVersion: 1 } }, b, 4)).toBeNull();
    await db.goalMcpGrant.update({ where: { id: a.grantId }, data: { scopes: ['goals:read'] } });
    expect(await change(a, null, 4)).toBeNull();
    await db.goalMcpGrant.update({ where: { id: admin.grantId }, data: { revokedAt: new Date() } });
    expect(await change(admin, null, 4)).toBeNull();
    expect(await db.decisionWorkItem.findUnique({ where: { id: item.id } })).toMatchObject({ assignedWorkerId: 'a', assignmentVersion: 4 });
  } finally {
    await db.goal.deleteMany({ where: { userId: ownerId } });
    await db.user.deleteMany({ where: { id: ownerId } });
    await db.$disconnect();
  }
}, 20000);
