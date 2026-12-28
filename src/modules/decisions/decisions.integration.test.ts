import 'reflect-metadata';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../config/prisma.service';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import type { AuthService } from '../auth/auth.service';
import { pendingWebsiteDecision, websiteAnswer } from '../../../docs/workroom/decision-fixtures';
import { DecisionsController } from './decisions.controller';
import { DecisionsService } from './decisions.service';

const database = process.env.DECISION_TEST_DATABASE_URL;
if (database) {
  const url = new URL(database);
  if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.pathname !== '/neon_decision_test') {
    throw new Error('Use a disposable local database named neon_decision_test');
  }
}
const db = database ? new PrismaService({ datasourceUrl: database }) : undefined;
const enabled = database ? test : test.skip;
const secret = 'disposable-decision-test-secret';
const jwt = new JwtService({ secret });
const { requester, prompt, reason, options } = pendingWebsiteDecision;
const content = { requester, prompt, reason, options };
const owner = randomUUID();
const other = randomUUID();
let app: INestApplication;
let base: string;

beforeAll(async () => {
  if (!db) return;
  await db.user.createMany({ data: [owner, other].map(id => ({ id, name: 'Test', email: `${id}@example.test` })) });
  const strategy = new JwtStrategy(new ConfigService({ JWT_SECRET: secret }), {
    validateUser: (id: string) => db.user.findUniqueOrThrow({ where: { id } }),
  } as AuthService);
  @Module({
    controllers: [DecisionsController],
    providers: [
      DecisionsService,
      { provide: PrismaService, useValue: db },
      { provide: JwtStrategy, useValue: strategy },
    ],
  })
  class Harness {}
  const { ExpressAdapter } = await import('@nestjs/platform-express');
  app = await NestFactory.create(Harness, new ExpressAdapter(), { logger: false, abortOnError: false });
  app.setGlobalPrefix('api');
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()) + '/api/decision-requests';
});

afterAll(async () => {
  if (!db) return;
  await db.user.deleteMany({ where: { id: { in: [owner, other] } } });
  if (app) await app.close();
  else await db.$disconnect();
});

function call(path = '', user?: string, body?: object) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (user) headers.authorization = `Bearer ${jwt.sign({ sub: user })}`;
  return fetch(base + path, { headers, method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined });
}

enabled('owner HTTP slice: persistence, retry/concurrency, independently released holds, and supersession', async () => {
  const prisma = db!;
  const producer = new DecisionsService(prisma);
  const goal = await prisma.goal.create({ data: { userId: owner, type: 'action', title: 'Launch a website', description: '' } });
  const foreign = await prisma.goal.create({ data: { userId: other, type: 'action', title: 'Foreign', description: '' } });
  const makeWork = (goalId: string, title: string) => prisma.decisionWorkItem.create({ data: { goalId, title } });
  const [design, build, unrelated, foreignItem] = await Promise.all([
    makeWork(goal.id, 'Design'), makeWork(goal.id, 'Build'), makeWork(goal.id, 'Unrelated'), makeWork(foreign.id, 'Foreign'),
  ]);
  await prisma.decisionWorkItem.update({ where: { id: build.id }, data: { status: 'in_progress' } });
  await expect(producer.create(owner, foreign.id, [foreignItem.id], content)).rejects.toThrow('Goal not found');
  await expect(producer.create(owner, goal.id, [foreignItem.id], content)).rejects.toThrow('Affected work not found');

  const main = await producer.create(owner, goal.id, [design.id, build.id], content);
  const overlapping = await producer.create(owner, goal.id, [design.id], content);
  const extra = await makeWork(goal.id, 'Copy');
  const multi = await producer.create(owner, goal.id, [build.id, extra.id], content);
  expect(main.affectedWork.map(w => w.status)).toEqual(['blocked', 'blocked']);
  expect((await call()).status).toBe(401);
  expect((await call('/' + main.id, other)).status).toBe(404);
  expect(await (await call('?goalId=' + goal.id, other)).json()).toEqual([]);
  const answer = '/' + main.id + '/answer';
  expect((await call(answer, other, websiteAnswer)).status).toBe(404);
  expect((await call(answer, owner, { ...websiteAnswer, userId: other })).status).toBe(400);
  expect((await call(answer, owner, { ...websiteAnswer, optionId: 'unknown' })).status).toBe(400);
  expect((await call(answer, owner, { ...websiteAnswer, version: 2 })).status).toBe(409);
  expect(await prisma.decisionNotification.count({ where: { requestId: main.id } })).toBe(0);

  const responses = await Promise.all([call(answer, owner, websiteAnswer), call(answer, owner, websiteAnswer)]);
  expect(responses.map(r => r.status)).toEqual([200, 200]);
  const first = await responses[0].json() as any;
  expect(await responses[1].json()).toEqual(first);
  expect(first.status).toBe('answered');
  expect(first.version).toBe(2);
  expect(first.affectedWork.map((w: any) => w.status)).toEqual(['blocked', 'blocked']);
  expect((await call(answer, owner, { ...websiteAnswer, optionId: 'minimal' })).status).toBe(409);
  expect((await call(answer, owner, { ...websiteAnswer, idempotencyKey: 'new-key' })).status).toBe(409);
  expect(await prisma.decisionNotification.findMany({ where: { requestId: main.id } })).toEqual([
    expect.objectContaining({ requestId: main.id, workerId: requester.workerId, optionId: websiteAnswer.optionId, version: 2, deliveredAt: null }),
  ]);

  await expect(producer.supersede(other, overlapping.id, 1, content)).rejects.toThrow('Decision request not found');
  const replacement = await producer.supersede(owner, overlapping.id, 1, { ...content, prompt: 'Revised question' });
  expect(await producer.get(owner, overlapping.id)).toMatchObject({ status: 'superseded', version: 2, supersededById: replacement.id });
  expect((await call('/' + overlapping.id + '/answer', owner, websiteAnswer)).status).toBe(409);
  expect(await prisma.decisionNotification.count({ where: { requestId: overlapping.id } })).toBe(0);
  expect(replacement.affectedWork[0].status).toBe('blocked');
  expect((await call('/' + replacement.id + '/answer', owner, websiteAnswer)).status).toBe(200);
  const resumed = await call('/' + multi.id + '/answer', owner, websiteAnswer);
  expect(resumed.status).toBe(200);
  expect((await resumed.json() as any).affectedWork).toEqual(expect.arrayContaining([
    { id: build.id, title: build.title, status: 'in_progress' },
    { id: extra.id, title: extra.title, status: 'ready' },
  ]));

  const fresh = new PrismaService({ datasourceUrl: database });
  try {
    const stored = await new DecisionsService(fresh).get(owner, main.id);
    expect(stored.status).toBe('answered');
    expect(stored.affectedWork).toEqual(expect.arrayContaining([
      { id: design.id, title: design.title, status: 'ready' },
      { id: build.id, title: build.title, status: 'in_progress' },
    ]));
    expect(await fresh.goal.findUnique({ where: { id: goal.id } })).toEqual(goal);
    expect(await fresh.decisionWorkItem.findUnique({ where: { id: unrelated.id } })).toEqual(unrelated);
  } finally {
    await fresh.$disconnect();
  }
}, 15000);
