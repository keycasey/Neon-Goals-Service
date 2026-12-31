import 'reflect-metadata';
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../config/prisma.service';
import { GoalsService } from '../goals/goals.service';
import { WorkroomController } from './workroom.controller';

const url = process.env.WORKROOM_ASSIGNMENT_TEST_URL;
if (url && !/^postgresql:\/\/postgres@127\.0\.0\.1:\d+\/wr_assign_test_\d+$/.test(url)) {
  throw new Error('Use a disposable local wr_assign_test database');
}
test.skipIf(!url)('project cards follow owner, feature and demo boundaries without exposing grants', async () => {
  const db = new PrismaService({ datasourceUrl: url });
  const owner = randomUUID(), other = randomUUID(), demo = randomUUID();
  try {
    await db.user.createMany({ data: [owner, other, demo].map(id => ({
      id, name: 'Test', email: id + '@example.invalid', isDemo: id === demo,
    })) });
    const project = await db.workroomProject.create({
      data: { ownerId: owner, title: 'Launch', outcome: 'Publish' },
    });
    await db.workroomProject.create({ data: { ownerId: demo, title: 'Demo', outcome: 'Hidden',
      tasks: { create: { title: 'Sample', acceptance: 'Hidden' } } } });
    const grant = await db.workroomAgentGrant.create({ data: {
      projectId: project.id, issuer: randomUUID(), subject: randomUUID(), expiresAt: new Date(Date.now()+60000),
    } });
    const task = await db.workroomTask.create({ data: {
      projectId: project.id, title: 'Publish', acceptance: 'Verified', assigneeGrantId: grant.id,
    } });
    const board = new WorkroomController(db, new ConfigService({ WORKROOM_PROJECTS_ENABLED: 'true' }));
    expect((await new WorkroomController(db).board(owner, '1')).items).toEqual([]);
    expect((await board.board(owner)).items).toEqual([]);
    for (const id of [other, demo]) expect(await board.board(id,'1')).toEqual({ items: [], workers: [] });
    const first = await board.board(owner,'1');
    expect(first.items).toHaveLength(1);
    expect(first.workers).toHaveLength(1);
    expect(first.items[0]).toMatchObject({ id: task.id, status: 'ready', projectId: project.id,
      points: null, assignedWorkerId: first.workers[0].workerId });
    for (const privateField of [grant.id, grant.issuer, grant.subject]) {
      expect(JSON.stringify(first)).not.toContain(privateField);
    }
    await db.workroomTask.update({ where: { id: task.id }, data: { state: 'in_progress' } });
    expect((await board.board(owner,'1')).items).toEqual([{ ...first.items[0], status: 'in_progress' }]);
  } finally {
    const ownerId = { in: [owner, demo] };
    await db.workroomTask.deleteMany({ where: { project: { ownerId } } });
    await db.workroomAgentGrant.deleteMany({ where: { project: { ownerId } } });
    await db.workroomProject.deleteMany({ where: { ownerId } });
    await db.user.deleteMany({ where: { id: { in: [owner, other, demo] } } });
    await db.$disconnect();
  }
});

test.skipIf(!url)('one owner filter per issuer and subject, not per project grant', async () => {
  const db = new PrismaService({ datasourceUrl: url });
  const owner = randomUUID(), other = randomUUID();
  const issuer = randomUUID(), subject = randomUUID();
  try {
    await db.user.createMany({ data: [owner, other].map(id => ({
      id, name: 'Owner', email: id + '@example.invalid',
    })) });
    async function assign(ownerId: string, source: string, principal: string) {
      const project = await db.workroomProject.create({ data: { ownerId, title: 'Launch', outcome: 'Review' } });
      const grant = await db.workroomAgentGrant.create({ data: {
        projectId: project.id, issuer: source, subject: principal, expiresAt: new Date(Date.now() + 60000),
      } });
      const task = await db.workroomTask.create({ data: {
        projectId: project.id, title: 'Review', acceptance: 'Verified', assigneeGrantId: grant.id,
      } });
      return { task, grant };
    }
    const first = await assign(owner, issuer, subject);
    const second = await assign(owner, issuer, subject);
    const independent = await assign(owner, randomUUID(), subject);
    const peer = await assign(owner, issuer, randomUUID());
    await assign(other, issuer, subject);
    const board = new WorkroomController(db, new ConfigService({ WORKROOM_PROJECTS_ENABLED: 'true' }));
    const view = await board.board(owner, '1');
    const worker = (id: string) => view.items.find(i => i.id === id)!.assignedWorkerId;
    const key = worker(first.task.id);
    expect(key).toBeTruthy();
    expect(view.items).toHaveLength(4);
    expect(view.workers).toHaveLength(3);
    expect(worker(second.task.id)).toBe(key);
    expect(worker(independent.task.id)).not.toBe(key);
    expect(worker(peer.task.id)).not.toBe(key);
    expect((await board.board(other,'1')).workers[0].workerId).not.toBe(key);
    await db.workroomAgentGrant.update({ where: { id: first.grant.id }, data: { revokedAt: new Date() } });
    expect(await board.board(owner, '1')).toEqual(view);
    for (const privateValue of [issuer, subject, first.grant.id, second.grant.id]) {
      expect(JSON.stringify(view)).not.toContain(privateValue);
    }
  } finally {
    const ownerId = { in: [owner, other] };
    await db.workroomTask.deleteMany({ where: { project: { ownerId } } });
    await db.workroomAgentGrant.deleteMany({ where: { project: { ownerId } } });
    await db.workroomProject.deleteMany({ where: { ownerId } });
    await db.user.deleteMany({ where: { id: ownerId } });
    await db.$disconnect();
  }
});

test.skipIf(!url)('canonical review goals appear once and stay within the owner team boundary', async () => {
  const db = new PrismaService({ datasourceUrl: url });
  const owner = randomUUID(), other = randomUUID();
  try {
    await db.user.createMany({ data: [owner, other].map(id => ({
      id, name: 'Test', email: id + '@example.invalid',
    })) });
    const team = await db.goalMcpTeam.create({ data: { ownerId: owner } });
    const shared = { userId: owner, mcpTeamId: team.id, description: '', type: 'action' as const };
    const item = await db.goal.create({ data: { ...shared, title: 'Shared review', status: 'ready_to_review' } });
    await db.goal.createMany({ data: [
      { ...shared, title: 'Archived', status: 'archived' },
      { ...shared, title: 'Private review', mcpTeamId: null, status: 'ready_to_review' },
      { ...shared, title: 'Epic', type: 'group', status: 'ready_to_review' },
    ] });
    const board = new WorkroomController(db);
    const goals = new GoalsService(db, null!, null!);
    expect((await goals.findAll(owner, { status: 'active' })).map(goal => goal.id)).toContain(item.id);
    expect((await goals.findAll(other, { status: 'active' }))).toEqual([]);
    expect((await board.board(owner)).goalItems).toBeUndefined();
    expect((await board.board(other, undefined, '1')).goalItems).toEqual([]);
    expect((await board.board(owner, undefined, '1')).goalItems).toEqual([
      { id: item.id, title: item.title, status: 'ready_to_review' },
    ]);
    await db.goal.update({ where: { id: item.id }, data: { status: 'active' } });
    expect((await board.board(owner, undefined, '1')).goalItems).toEqual([
      { id: item.id, title: item.title, status: 'active' },
    ]);
  } finally {
    await db.goal.deleteMany({ where: { userId: owner } });
    await db.user.deleteMany({ where: { id: { in: [owner, other] } } });
    await db.$disconnect();
  }
});
