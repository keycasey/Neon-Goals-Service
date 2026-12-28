import { expect, mock, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { WorkroomProvisioningController } from './workroom-provisioning.controller';

const project = {
  title: 'Fixture project',
  outcome: 'Verify the accepted behavior',
  sourceUrl: 'https://discord.com/channels/123456789012345678/123456789012345679/123456789012345680',
  tasks: [{ title: 'Verify the route', acceptance: 'Valid request succeeds' }],
};
const enabled = { get: () => 'true' } as never;

test('provisioning fails closed before querying and rejects caller-selected ownership', async () => {
  const findFirst = mock(async () => null);
  const db = { workroomProject: { findFirst } } as never;
  const disabled = new WorkroomProvisioningController({ get: (key: string) =>
    key === 'WORKROOM_PROJECTS_ENABLED' ? 'true' : undefined,
  } as never, db);
  const on = new WorkroomProvisioningController(enabled, db);
  await expect(disabled.provision('owner', project)).rejects.toThrow('Not Found');
  await expect(on.provision('', project)).rejects.toThrow('Not Found');
  for (const body of [
    { ...project, ownerId: 'another-owner' },
    { ...project, tasks: [{ ...project.tasks[0], state: 'complete' }] },
    { ...project, tasks: [] },
    { ...project, sourceUrl: project.sourceUrl + '?token=bad' },
  ]) {
    await expect(on.provision('owner', body)).rejects.toThrow('Invalid Workroom project');
  }
  expect(findFirst).not.toHaveBeenCalled();
});

const databaseUrl = process.env.WORKROOM_TEST_DATABASE_URL;
test.skipIf(!databaseUrl)('PostgreSQL provisions initial tasks atomically and deduplicates by owner and source', async () => {
  const db = new PrismaClient({ datasourceUrl: databaseUrl });
  const prefix = randomUUID();
  const ids = ['first', 'second', 'demo'].map(name => prefix + name);
  const controller = new WorkroomProvisioningController(enabled, db as never);
  try {
    await db.user.createMany({
      data: ids.map((id, i) => ({ id, name: id, email: id + '@example.invalid', isDemo: i === 2 })),
    });
    await expect(controller.provision(ids[2], project)).rejects.toThrow('Not Found');
    await expect(controller.provision(prefix + 'missing', project)).rejects.toThrow('Not Found');
    const [a, retry] = await Promise.all([
      controller.provision(ids[0], project),
      controller.provision(ids[0], project),
    ]);
    const b = await controller.provision(ids[1], project);
    expect(a).toEqual(retry);
    expect(a.id).not.toBe(b.id);
    expect(await controller.provision(ids[0], { ...project, title: 'Changed on retry' })).toEqual(a);
    const rows = await db.workroomProject.findMany({ where: { ownerId: { in: ids } }, include: { tasks: true } });
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.title).toBe(project.title);
      expect(row.tasks).toHaveLength(1);
      expect(row.tasks[0].state).toBe('pending');
      expect(row.tasks[0].acceptance).toBe(project.tasks[0].acceptance);
    }
  } finally {
    try {
      await db.$transaction([
        db.workroomTask.deleteMany({ where: { project: { ownerId: { in: ids } } } }),
        db.workroomProject.deleteMany({ where: { ownerId: { in: ids } } }),
        db.user.deleteMany({ where: { id: { in: ids } } }),
      ]);
    } finally {
      await db.$disconnect();
    }
  }
}, 15000);
