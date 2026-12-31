import { afterAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type OpenAI from 'openai';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../config/prisma.service';
import { GoalBriefService, type GoalBrief } from './goal-brief.service';
import { GoalApplicationService } from './application/goal-application.service';

const dbUrl = process.env.GOAL_BRIEF_TEST_DATABASE_URL;
const prisma = dbUrl ? new PrismaService({ datasources: { db: { url: dbUrl } } }) : null;
afterAll(async () => { await prisma?.$disconnect(); });

test.skipIf(!prisma)('agent brief generation, ownership, stale jobs and fallback with Postgres', async () => {
  const db = prisma!;
  const app = new GoalApplicationService(db);
  const cutoff = new Date(Date.now() - 60_000);
  const config = new ConfigService({
    GOAL_BRIEF_AI_ENABLED: 'true', OPENAI_API_KEY: 'disposable-mock-not-a-real-key',
    GOAL_BRIEF_AI_CREATED_AFTER: cutoff.toISOString(),
  });
  const id = randomUUID();
  const owner = await db.user.create({ data: { name: 'Fixture', email: `brief-${id}@example.test` } });
  const other = await db.user.create({ data: { name: 'Other', email: `other-${id}@example.test` } });

  const draft = { title: 'Set up a private agent board', summary: 'Verify GitHub sign-in.' };
  const override = { title: 'Private board setup', summary: 'Check sign-in and private access.' };
  class StubJob extends GoalBriefService {
    job: () => Promise<GoalBrief | null> = async () => draft;
    protected override summarize(_client: OpenAI) { return this.job(); }
  }
  const worker = new StubJob(db, config);
  try {
    const older = await db.goal.create({ data: {
      userId: owner.id, type: 'action', title: 'Pre-activation goal', description: '',
      agentCreated: true, briefPending: true, createdAt: cutoff,
    } });
    await db.goal.update({ where: { id: older.id }, data: { description: 'Edited after activation' } });
    const description = '# Board setup\n\n- Verify private access\n- Keep the original notes.';
    const source = await app.createGoal(owner.id, {
      type: 'action', title: 'Long original board title', description, details: {}, clientRequestId: id,
    });
    const key = { id: source.goal.id };
    const before = await db.goal.findUniqueOrThrow({ where: key });
    expect(before.briefPending).toBe(true);
    expect(before.agentCreated).toBe(true);
    const replay = await app.createGoal(owner.id, {
      type: 'action', title: 'Long original board title', description, details: {}, clientRequestId: id,
    });
    expect(replay.goal.id).toBe(key.id);
    await expect(worker.setOverride(key.id, other.id, override)).rejects.toThrow('Agent-created goal not found');
    await worker.setOverride(key.id, owner.id, override);
    await worker.generatePending();
    const generated = await db.goal.findUniqueOrThrow({ where: key });
    expect(generated.generatedBrief).toEqual(draft);
    expect(await db.goal.findUniqueOrThrow({ where: { id: older.id } })).toMatchObject({
      generatedBrief: null, briefPending: true,
    });
    expect(generated.briefOverride).toEqual(override);
    expect(generated.updatedAt).toEqual(before.updatedAt);
    expect(generated.briefPending).toBe(false);
    expect((await app.getGoal(owner.id, key.id)).goal).toMatchObject({ description, title: before.title });
    expect((await app.getGoal(owner.id, key.id)).goal).not.toHaveProperty('briefOverride');

    const edit = await db.goal.update({ where: key, data: { description: 'New agent instructions' } });
    expect(edit.briefPending).toBe(true);
    expect(edit.generatedBrief).toBeNull();
    worker.job = async () => {
      await db.goal.update({ where: key, data: { description: 'Newer agent instructions' } });
      return draft;
    };
    await worker.generatePending();
    const stale = await db.goal.findUniqueOrThrow({ where: key });
    expect(stale.generatedBrief).toBeNull();
    expect(stale.briefPending).toBe(true);
    expect(stale.briefOverride).toEqual(override);
    worker.job = async () => { throw new Error('Provider unavailable'); };
    await worker.generatePending();
    await worker.setOverride(key.id, owner.id, null);
    const failed = await db.goal.findUniqueOrThrow({ where: key });
    expect(failed).toMatchObject({
      generatedBrief: null, briefPending: false, briefOverride: null, description: 'Newer agent instructions',
    });

    const human = await db.goal.create({ data: { type: 'action', title: 'Human goal', description: '', userId: owner.id } });
    await expect(worker.setOverride(human.id, owner.id, override)).rejects.toThrow('Agent-created goal not found');
    expect(human.briefPending).toBe(false);
  } finally {
    await db.user.deleteMany({ where: { id: { in: [owner.id, other.id] } } });
  }
});
