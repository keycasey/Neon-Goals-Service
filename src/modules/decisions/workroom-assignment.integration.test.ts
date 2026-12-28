import 'reflect-metadata';
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../config/prisma.service';
import { assignWorkroomItem } from './workroom-assignment';
import { WorkroomController } from './workroom.controller';

const url = process.env.WORKROOM_ASSIGNMENT_TEST_URL;
if (url && !/^postgresql:\/\/postgres@127\.0\.0\.1:\d+\/wr_assign_test_\d+$/.test(url)) {
  throw new Error('Use a disposable local wr_assign_test database');
}
test.skipIf(!url)('owner assignment serializes capacity and rejects stale, foreign and unavailable targets', async () => {
  const db = new PrismaService({ datasourceUrl: url });
  const owner = randomUUID(), other = randomUUID();
  try {
    await db.user.createMany({ data: [owner, other].map(id => ({ id, name: 'Test', email: id + '@example.invalid' })) });
    const make = async (userId: string, points: number, assignedWorkerId: string | null = null, done = false) => {
      const goal = await db.goal.create({ data: { userId, type: 'action', title: 'Review', description: '' } });
      return db.decisionWorkItem.create({ data: { goalId: goal.id, title: 'Test', points, assignedWorkerId,
        status: done ? 'completed' : 'ready' } });
    };
    const assign = (itemId: string, workerId: string | null, expectedVersion = 0) =>
      assignWorkroomItem(db, owner, { itemId, workerId, expectedVersion },
        async (_, user, worker) => user === owner && ['a', 'b'].includes(worker));
    const first = await make(owner, 8), second = await make(owner, 8);
    await make(owner, 12, 'a');
    const done = await make(owner, 30, 'a', true);
    const foreign = await make(other, 12, 'a');
    await db.workroomCapacity.create({ data: { userId: owner, workerId: 'b', capacityPoints: 7 } });
    expect(await assign(foreign.id, null)).toBeNull();
    expect(await assign(done.id, null)).toBeNull();
    expect(await assign(first.id, 'missing')).toBeNull();
    const results = await Promise.all([assign(first.id, 'a'), assign(second.id, 'a')]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const id = results.find(Boolean)!.itemId;
    const board = await new WorkroomController(db).board(owner);
    expect(board.workers.find(w => w.workerId === 'a')?.assignedUnfinishedPoints).toBe(20);
    expect(board.items.find(i => i.id === id)).toMatchObject({ assignedWorkerId: 'a', assignmentVersion: 1 });
    expect(board.items.some(i => i.id === foreign.id)).toBe(false);
    expect(await assign(id, 'b', 1)).toBeNull();
    expect(await assign(id, null, 0)).toBeNull();
    expect(await assign(id, null, 1)).toMatchObject({ assignmentVersion: 2 });
    expect(await assign(id, 'a', 2)).toMatchObject({ assignmentVersion: 3 });
    expect(await assign(id, null, 1)).toBeNull();
    const moves = await Promise.all([assign(id, null, 3), assign(id, null, 3)]);
    expect(moves.filter(Boolean)).toHaveLength(1);
    expect(await assign((await make(owner, 7)).id, 'b')).toMatchObject({ assignmentVersion: 1 });
  } finally {
    await db.user.deleteMany({ where: { id: { in: [owner, other] } } });
    await db.$disconnect();
  }
}, 20000);
