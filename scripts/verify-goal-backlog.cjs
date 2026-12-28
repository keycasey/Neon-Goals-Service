// Build first; use a freshly migrated disposable database on the isolated PostgreSQL.
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Module, ValidationPipe } = require('@nestjs/common');
const { ConfigService } = require('@nestjs/config');
const { NestFactory } = require('@nestjs/core');
const { sign } = require('jsonwebtoken');
const src = '../dist/src';
const { PrismaService } = require(src + '/config/prisma.service');
const { GoalsController } = require(src + '/modules/goals/goals.controller');
const { GoalsService } = require(src + '/modules/goals/goals.service');
const { GoalApplicationService } = require(src + '/modules/goals/application/goal-application.service');
const { ScraperService } = require(src + '/modules/scraper/scraper.service');

async function main() {
  const url = new URL(process.env.BACKLOG_TEST_DATABASE_URL ?? '');
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.host, '127.0.0.1:32772');
  assert.match(url.pathname, /^\/neon_backlog_22_\d{14}$/);
  const db = new PrismaService({ datasourceUrl: url.href });
  const jwtSecret = randomUUID();
  const agentApiKey = randomUUID();
  const noProvider = { parseQuery: () => assert.fail('Backlog must not call an external provider') };
  const scraper = new ScraperService(db, {}, noProvider);
  class Harness {}
  Module({
    controllers: [GoalsController],
    providers: [
      { provide: ConfigService, useValue: new ConfigService({ JWT_SECRET: jwtSecret, AGENT_API_KEY: agentApiKey }) },
      { provide: GoalsService, useValue: new GoalsService(db, scraper, noProvider) },
      { provide: ScraperService, useValue: scraper },
    ],
  })(Harness);

  let app;
  try {
    app = await NestFactory.create(Harness, { logger: false, abortOnError: false });
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({
      whitelist: true, forbidNonWhitelisted: true, transform: true,
      transformOptions: { enableImplicitConversion: true },
    }));
    await app.listen(0, '127.0.0.1');
    const endpoint = (await app.getUrl()) + '/api/goals';
    const createUser = () => db.user.create({
      data: { email: randomUUID() + '@example.test', name: 'Synthetic Backlog test' },
    });
    const [owner, other] = await Promise.all([createUser(), createUser()]);
    const auth = (sub, claims = {}) => ({ authorization: 'Bearer ' + sign({ sub, ...claims }, jwtSecret) });
    const request = async (path, headers, method = 'GET', body) => {
      const response = await fetch(endpoint + path, {
        method, headers: { ...headers, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };
    const create = (userId, status, type = 'action') => db.goal.create({
      data: { userId, status, type, title: randomUUID(), description: 'Retain this goal',
        ...(type === 'item' ? { itemData: { create: { category: 'vehicle', bestPrice: 0, retailerUrl: 'https://example.test', retailerName: 'Synthetic', statusBadge: 'pending_search' } } }
          : { actionData: { create: { completionPercentage: 50, tasks: { create: [
            { title: 'Done task', completed: true }, { title: 'Open task' },
          ] } } } }),
      },
    });
    const [goal, item, completed, archived, foreign] = await Promise.all([
      create(owner.id), create(owner.id, undefined, 'item'), create(owner.id, 'completed'),
      create(owner.id, 'archived'), create(other.id, 'backlog'),
    ]);
    const ownerAuth = auth(owner.id);
    const patch = (row, status, headers = ownerAuth) => request('/' + row.id, headers, 'PATCH', { status });
    assert.equal(goal.status, 'active');
    const defaultCreated = await request('/action', ownerAuth, 'POST', { title: 'Default status', description: 'Synthetic goal' });
    assert.equal(defaultCreated.status, 201, JSON.stringify(defaultCreated.body));
    assert.equal(defaultCreated.body.status, 'active');
    assert.equal((await request('/action', ownerAuth, 'POST', { title: 'Not a new create input', description: 'Synthetic goal', status: 'backlog' })).status, 400);
    assert.equal((await request('/' + goal.id + '/action', ownerAuth, 'PATCH', { status: 'backlog' })).status, 400);
    assert.equal((await patch(goal, 'backlog', {})).status, 401);
    assert.equal((await patch(goal, 'backlog', auth(other.id))).status, 404);
    assert.equal((await patch(goal, 'backlog', { 'x-api-key': agentApiKey })).status, 404);
    assert.equal((await patch(foreign, 'active')).status, 404);
    assert.equal((await patch(goal, 'Backlog')).status, 400);
    assert.equal((await request('/' + goal.id, ownerAuth)).body.status, 'active');

    const job = await db.scrapeJob.create({ data: { goalId: item.id, status: 'pending' } });
    assert.equal((await patch(item, 'backlog')).body.status, 'backlog');
    await scraper.refreshAllActiveCandidates();
    await scraper.queueCandidateAcquisition(item.id);
    await scraper.processPendingJobs();
    assert.equal(await scraper.getNextPendingJob(), null);
    assert.equal(await db.scrapeJob.count({ where: { goalId: item.id } }), 1);
    assert.equal((await db.scrapeJob.findUniqueOrThrow({ where: { id: job.id } })).status, 'pending');

    const moved = await patch(goal, 'backlog');
    assert.equal(moved.status, 200);
    assert.equal(moved.body.status, 'backlog');
    assert.equal(moved.body.actionData.completionPercentage, 50);
    assert.deepEqual(moved.body.actionData.tasks.map(x => x.completed).sort(), [false, true]);
    const read = await request('/' + goal.id, ownerAuth);
    assert.equal(read.body.status, 'backlog');
    const canonical = await new GoalApplicationService(db).getGoal(owner.id, goal.id);
    assert.equal(canonical.goal.status, 'backlog');
    const ids = async (query, headers = ownerAuth) => {
      const result = await request(query, headers);
      assert.equal(result.status, 200);
      return result.body.map(row => row.id).sort();
    };
    assert.deepEqual(await ids('?status=backlog'), [goal.id, item.id].sort());
    assert.deepEqual(await ids('?type=action&status=backlog'), [goal.id]);
    assert.deepEqual(await ids('?status=backlog', auth(other.id)), [foreign.id]);
    assert.deepEqual(await ids('?status=backlog', { 'x-api-key': agentApiKey }), []);
    assert.ok(!(await ids('?status=active')).includes(goal.id));
    assert.deepEqual(await ids('?status=completed'), [completed.id]);
    assert.deepEqual(await ids('?status=archived'), [archived.id]);
    assert.ok((await ids('')).includes(goal.id));

    assert.equal((await patch(goal, 'active')).body.status, 'active');
    assert.equal((await patch(item, 'active')).body.status, 'active');
    assert.deepEqual(await ids('?status=backlog'), []);
    assert.equal((await request('/' + goal.id, ownerAuth)).body.actionData.completionPercentage, 50);
    assert.equal(await db.scrapeJob.count({ where: { goalId: item.id } }), 1);
    assert.equal((await db.scrapeJob.findUniqueOrThrow({ where: { id: job.id } })).status, 'pending');
    assert.equal((await db.goal.findUniqueOrThrow({ where: { id: foreign.id } })).status, 'backlog');
    assert.equal((await scraper.getNextPendingJob()).id, job.id);
    console.log('PASS: owner backlog/active HTTP round-trip, data-neutral agent and owner isolation, read types, unchanged defaults and statuses, and no Backlog scrape dispatch');
  } finally {
    await app?.close();
    await db.$disconnect();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
