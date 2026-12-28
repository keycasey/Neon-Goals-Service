import 'reflect-metadata';
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../config/prisma.service';
import { WorkroomController } from './workroom.controller';

const url = process.env.WORKROOM_ASSIGNMENT_TEST_URL;
if (url && !/^postgresql:\/\/postgres@127\.0\.0\.1:\d+\/wr_assign_test_\d+$/.test(url)) {
  throw new Error('Disposable database only');
}
test.skipIf(!url)('linked Epics are unique, project-bound and owner scoped', async () => {
  const db = new PrismaService({ datasourceUrl: url });
  const owner = randomUUID(), other = randomUUID();
  const ownerId = { in: [owner, other] };
  try {
    await db.user.createMany({ data: [owner, other].map(id => ({ id, name: 'Test', email: id + '@example.invalid' })) });
    const project = (id: string) => db.workroomProject.create({ data: { ownerId: id, title: 'Test', outcome: 'QA' } });
    const a = await project(owner), b = await project(owner), foreign = await project(other);
    const create = (projectId: string, key = 'ER-01') => db.workroomEpic.create({
      data: { projectId, key, title: 'Review', summary: 'Identify gaps', criteria: ['No duplicates'] },
    });
    const { createdAt: _, ...epic } = await create(a.id);
    await create(a.id, 'Unlinked');
    await expect(create(a.id)).rejects.toMatchObject({ code: 'P2002' });
    const task = () => db.workroomTask.create({ data: { projectId: a.id, title: 'Check', acceptance: 'Done' } });
    const first = await task(), second = await task();
    const board = new WorkroomController(db, new ConfigService({ WORKROOM_PROJECTS_ENABLED: 'true' }));
    const read = () => board.board(owner, '1');
    expect(await read()).not.toHaveProperty('linkedEpics');
    const connect = (id: string, epicId: string) => db.workroomTask.update({ where: { id }, data: { epicId } });
    for (const p of [b, foreign]) {
      const wrong = await create(p.id);
      await expect(connect(first.id, wrong.id)).rejects.toMatchObject({ code: 'P2003' });
      expect(await db.workroomTask.findUnique({ where: { id: first.id } })).toEqual(first);
    }
    await connect(first.id, epic.id);
    await connect(second.id, epic.id);
    const result = await read();
    expect(result.linkedEpics).toEqual([epic]);
    expect(result.items.map(i => i.id).sort()).toEqual([first.id, second.id].sort());
    for (const item of result.items) expect(item).toMatchObject({ epicId: epic.id, projectId: a.id });
    expect(await read()).toEqual(result);
    expect(await board.board(other, '1')).toEqual({ items: [], workers: [] });
    expect(await board.board(owner)).toEqual({ items: [], workers: [] });
    await expect(db.workroomEpic.delete({ where: { id: epic.id } })).rejects.toMatchObject({ code: 'P2003' });
  } finally {
    await db.workroomTask.deleteMany({ where: { project: { ownerId } } });
    await db.workroomEpic.deleteMany({ where: { project: { ownerId } } });
    await db.workroomProject.deleteMany({ where: { ownerId } });
    await db.user.deleteMany({ where: { id: ownerId } });
    await db.$disconnect();
  }
}, 20000);
