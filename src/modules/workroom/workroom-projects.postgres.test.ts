import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { WorkroomProjectsController } from './workroom-projects.controller';

const databaseUrl = process.env.WORKROOM_TEST_DATABASE_URL;

test.skipIf(!databaseUrl)('PostgreSQL isolates projects and tasks by owner and excludes demo data', async () => {
  const db = new PrismaClient({ datasourceUrl: databaseUrl });
  const rollback = new Error('Rollback Workroom fixtures');
  const prefix = randomUUID();
  const source = (actor: string) => 'https://discord.com/channels/123456789012345678/123456789012345679/12345678901234568' +
    ({ 'owner-a': '0', 'owner-b': '1', demo: '2' }[actor]);
  try {
    await db.$transaction(async (tx) => {
      const controller = new WorkroomProjectsController(
        { get: () => 'true' } as never,
        tx as never,
      );
      for (const actor of ['owner-a', 'owner-b', 'demo']) {
        await tx.user.create({
          data: {
            id: prefix + actor,
            name: actor,
            email: prefix + actor + '@example.invalid',
            isDemo: actor === 'demo',
          },
        });
        await tx.workroomProject.create({
          data: {
            ownerId: prefix + actor, title: actor, outcome: 'Test outcome', sourceUrl: source(actor),
            tasks: { create: { title: actor + ' task', acceptance: 'Test acceptance' } },
          },
        });
      }
      for (const actor of ['owner-a', 'owner-b']) {
        const projects = await controller.list(prefix + actor);
        expect(projects.map(project => project.title)).toEqual([actor]);
        expect(projects.map(project => project.sourceUrl)).toEqual([source(actor)]);
        expect(projects[0].tasks.map(task => task.title)).toEqual([actor + ' task']);
        expect(projects[0]).not.toHaveProperty('ownerId');
      }
      expect(await controller.list(prefix + 'demo')).toEqual([]);
      expect(await controller.list(prefix + 'unrelated')).toEqual([]);
      throw rollback;
    }, { timeout: 10000 });
  } catch (error) {
    if (error !== rollback) throw error;
  } finally {
    await db.$disconnect();
  }
}, 15000);
