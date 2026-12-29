import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { WorkroomProvisioningController } from './workroom-provisioning.controller';

const url = process.env.WORKROOM_TEST_DATABASE_URL;
test.skipIf(!url)('owner creates one project Epic without replacing existing work or granting access', async () => {
  const db = new PrismaClient({ datasourceUrl: url });
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const controller = (off = '') => new WorkroomProvisioningController({
    get: (key: string) => key === off ? 'false' : 'true',
  } as never, db as never);
  const input = { key: 'TRUST', title: 'Trust', summary: 'Reliability', criteria: ['Track regressions'] };
  const ownerId = { in: ids };
  try {
    await db.user.createMany({ data: ids.map((id, i) => ({ id, email: id + '@example.invalid', name: id, isDemo: i === 2 })) });
    const projects = await Promise.all(ids.map(id => db.workroomProject.create({
      data: { ownerId: id, title: 'Test', outcome: 'QA' },
    })));
    const id = projects[0].id;
    for (const flag of ['WORKROOM_PROJECTS_ENABLED', 'WORKROOM_PROVISIONING_ENABLED']) {
      await expect(controller(flag).provisionEpic(ids[0], id, input)).rejects.toThrow('Not Found');
    }
    const api = controller();
    await expect(api.provisionEpic(ids[2], projects[2].id, input)).rejects.toThrow('Not Found');
    await expect(api.provisionEpic(ids[0], id, { ...input, ownerId: ids[1] })).rejects.toThrow('Invalid');
    const create = () => api.provisionEpic(ids[0], id, input);
    const [a, b] = await Promise.all([create(), create()]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ ...input, projectId: id });
    await expect(api.provisionEpic(ids[1], id, input)).rejects.toThrow('Not Found');
    await expect(api.provisionEpic(ids[0], id, { ...input, criteria: ['Changed'] })).rejects.toThrow('already in use');
    expect(await create()).toEqual(a);
    expect(await db.workroomEpic.count({ where: { project: { ownerId } } })).toBe(1);
    expect(await db.workroomAgentGrant.count({ where: { project: { ownerId } } })).toBe(0);
  } finally {
    await db.workroomEpic.deleteMany({ where: { project: { ownerId } } });
    await db.workroomProject.deleteMany({ where: { ownerId } });
    await db.user.deleteMany({ where: { id: ownerId } });
    await db.$disconnect();
  }
}, 15000);
