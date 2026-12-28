// Build with bun run build:deploy first. This harness deliberately leaves its
// randomly named fixtures in the isolated database; it never touches shared QA.
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { ConfigService } = require('@nestjs/config');
const { ExpressAdapter } = require('@nestjs/platform-express');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const src = '../dist/src';
const { PrismaService } = require(src + '/config/prisma.service');
const { McpAuthGuard, hashMcpToken } = require(src + '/modules/mcp/mcp-auth.guard');
const { McpController } = require(src + '/modules/mcp/mcp.controller');
const { McpOAuthService } = require(src + '/modules/mcp/mcp-oauth.service');
const { McpServerFactory } = require(src + '/modules/mcp/mcp-server.factory');
const { GoalApplicationService } = require(src + '/modules/goals/application/goal-application.service');
const { WishlistService } = require(src + '/modules/wishlist/wishlist.service');
const { TodosService } = require(src + '/modules/todos/todos.service');

async function main() {
  const url = new URL(process.env.TEAM_MCP_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/neon_team_mcp_test');
  assert.equal(url.protocol, 'postgresql:');
  const db = new PrismaService({ datasourceUrl: url.href });
  const config = new ConfigService({
    MCP_ENABLED: 'true', MCP_TEAM_GRANTS_ENABLED: 'true', MCP_PERSONAL_GRANTS_ENABLED: 'true',
    MCP_OAUTH_ENABLED: 'false',
  });
  class Harness {}
  Module({
    controllers: [McpController],
    providers: [
      { provide: PrismaService, useValue: db },
      { provide: ConfigService, useValue: config },
      // Personal OAuth is disabled; no browser login service is needed.
      { provide: McpOAuthService, useValue: new McpOAuthService(config, db, undefined) },
      McpAuthGuard, McpServerFactory, GoalApplicationService, WishlistService, TodosService,
    ],
  })(Harness);

  let app;
  const clients = [];
  try {
    app = await NestFactory.create(Harness, new ExpressAdapter(), { logger: false, abortOnError: false });
    app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1');
    const endpoint = new URL('/api/mcp', await app.getUrl());
    async function connect(token) {
      const client = new Client({ name: 'local-team-goal-tests', version: '1.0.0' });
      clients.push(client);
      const transport = new StreamableHTTPClientTransport(endpoint, {
        requestInit: { headers: { authorization: 'Bearer ' + token } },
      });
      await client.connect(transport);
      return client;
    }
    const syntheticToken = prefix => prefix + randomBytes(32).toString('base64url');
    const owner = await db.user.create({ data: { name: 'Local test', email: randomUUID() + '@example.test' } });
    const makeTeam = () => db.goalMcpTeam.create({ data: { ownerId: owner.id } });
    const anotherOwner = await db.user.create({ data: { name: 'Other local user', email: randomUUID() + '@example.test' } });
    const anotherOwnerTeam = await db.goalMcpTeam.create({ data: { ownerId: anotherOwner.id } });
    const anotherOwnerGoal = await db.goal.create({ data: { title: 'Other owner goal', description: '', type: 'action',
      userId: anotherOwner.id, mcpTeamId: anotherOwnerTeam.id } });
    const teamA = await makeTeam();
    const teamB = await makeTeam();
    const member = (team, subject, role) => db.goalMcpMember.create({
      data: { teamId: team.id, issuer: 'https://issuer.example.test', subject, role },
    });
    const [worker, coworker, orch, foreign] = await Promise.all([
      member(teamA, 'worker-a', 'worker'), member(teamA, 'worker-b', 'worker'),
      member(teamA, 'orchestrator', 'orchestrator'), member(teamB, 'worker-a', 'worker'),
    ]);
    const expiresAt = new Date(Date.now() + 600_000);
    async function grant(who, scopes = ['goals:write'], expiry = expiresAt) {
      const token = syntheticToken('ngteam_');
      await db.goalMcpGrant.create({ data: { memberId: who.id, tokenHash: hashMcpToken(token), scopes, expiresAt: expiry } });
      return token;
    }
    const newGoal = (title, team, assigned, parentGoalId = null, type = 'action') =>
      db.goal.create({ data: {
        title, type, description: '', userId: owner.id, mcpTeamId: team?.id,
        mcpAssigneeId: assigned?.id, parentGoalId,
        ...(type === 'action' ? { actionData: { create: {} } } : { groupData: { create: {} } }),
      } });
    const group = await newGoal('Group', teamA, null, null, 'group');
    const mine = await newGoal('Assigned to me', teamA, worker, group.id);
    const unassigned = await newGoal('Unassigned', teamA, null, group.id);
    const theirs = await newGoal('Other worker', teamA, coworker, group.id);
    const outside = await newGoal('Other team', teamB, foreign);
    const personal = await newGoal('Private goal', null, null);
    const foreignGroup = await newGoal('Hidden parent', teamB, foreign, null, 'group');
    const hiddenRelation = await newGoal('Legacy linked goal', teamA, worker, foreignGroup.id);
    await assert.rejects(newGoal('Invalid assignment', teamA, foreign), { code: 'P2003' });
    await assert.rejects(newGoal('Invalid owner', anotherOwnerTeam), { code: 'P2003' });

    const workerToken = await grant(worker);
    const w = await connect(workerToken);
    const o = await connect(await grant(orch));
    const r = await connect(await grant(worker, ['goals:read']));
    const humanToken = syntheticToken('ngmcp_');
    await db.mcpPersonalGrant.create({ data: {
      userId: owner.id, tokenHash: hashMcpToken(humanToken), scopes: ['goals:write'], expiresAt, name: 'Local personal test',
    } });
    const h = await connect(humanToken);
    const call = (c, name, args = {}) => c.callTool({ name, arguments: args });
    async function ok(c, name, args) {
      const response = await call(c, name, args);
      assert.ok(!response.isError, name + ' must succeed');
      return response.structuredContent;
    }
    async function denied(c, name, args) {
      let result;
      try { result = await call(c, name, args); }
      catch (error) {
        assert.match(String(error), /403|not found|not registered/i);
        return;
      }
      assert.equal(result.isError, true, name + ' must be denied');
    }
    const ids = rows => rows.map(x => x.id).sort();
    const write = (goal, extra = {}, key = randomUUID()) => ({ goalId: goal.id, clientRequestId: key, ...extra });

    const toolNames = (await w.listTools()).tools.map(t => t.name);
    assert.ok(toolNames.includes('assign_goal') && toolNames.includes('update_goal_task'));
    assert.ok(!toolNames.some(name => /todo|wishlist/.test(name)));
    assert.ok(!(await r.listTools()).tools.some(t => t.name === 'assign_goal'));
    assert.ok((await h.listTools()).tools.some(t => t.name === 'list_todos'));
    assert.equal((await ok(w, 'get_team_goal_context')).memberId, worker.id);
    assert.deepEqual(ids((await ok(w, 'list_goals')).goals), ids([group, mine, unassigned, hiddenRelation]));
    const page = await ok(w, 'list_goals', { limit: 2 });
    assert.equal(page.goals.length, 2);
    assert.deepEqual(ids([...page.goals, ...(await ok(w, 'list_goals', { cursor: page.nextCursor })).goals]),
      ids([group, mine, unassigned, hiddenRelation]));
    assert.deepEqual(ids((await ok(o, 'list_goals')).goals), ids([group, mine, unassigned, theirs, hiddenRelation]));
    assert.equal((await ok(h, 'get_goal', { goalId: personal.id })).goal.id, personal.id);
    assert.equal((await ok(h, 'get_goal', { goalId: theirs.id })).goal.id, theirs.id);
    assert.deepEqual(ids((await ok(w, 'get_goal', { goalId: group.id })).goal.subgoals), ids([mine, unassigned]));
    const hidden = (await ok(w, 'get_goal', { goalId: hiddenRelation.id })).goal;
    assert.equal(hidden.parentGoalId, null);
    assert.equal(hidden.parent, null);
    // Check all existing mutation entry points against disallowed rows.
    const tools = [
      ['get_goal', goal => ({ goalId: goal.id })],
      ['update_goal', goal => write(goal, { title: 'Not allowed' })],
      ['set_goal_status', goal => write(goal, { status: 'archived' })],
      ['add_goal_task', goal => write(goal, { title: 'Not allowed' })],
      ['update_goal_task', goal => write(goal, { taskId: 'no-task', completed: true })],
      ['remove_goal_task', goal => write(goal, { taskId: 'no-task' })],
      ['assign_goal', goal => write(goal, { memberId: worker.id })],
    ];
    for (const [name, args] of tools) {
      for (const goal of [outside, personal, anotherOwnerGoal]) {
        await denied(o, name, args(goal));
        await denied(w, name, args(goal));
      }
      await denied(w, name, args(theirs));
    }
    await denied(w, 'list_wishlist_items');
    await denied(h, 'get_goal', { goalId: anotherOwnerGoal.id });
    await denied(w, 'assign_goal', write(unassigned));
    await denied(w, 'update_goal', write(mine, { title: 'Role spoof', role: 'orchestrator' }));
    await denied(r, 'update_goal', write(mine, { title: 'Read cannot write' }));
    await denied(w, 'assign_goal', write(unassigned, { memberId: coworker.id }));
    await denied(o, 'assign_goal', write(unassigned, { memberId: foreign.id }));
    for (const before of [mine, theirs, unassigned, outside, personal, anotherOwnerGoal]) {
      const after = await db.goal.findUniqueOrThrow({ where: { id: before.id } });
      assert.deepEqual(after, before, 'Denied calls must not change goal rows');
      assert.equal(await db.task.count({ where: { actionGoal: { goalId: before.id } } }), 0);
    }
    const create = { type: 'action', title: 'New team goal', details: {}, clientRequestId: randomUUID() };
    await denied(w, 'create_goal', { ...create, parentGoalId: foreignGroup.id });
    await denied(w, 'create_goal', { ...create, teamId: teamB.id, userId: anotherOwner.id });
    await denied(w, 'update_goal', write(mine, { parentGoalId: foreignGroup.id }));
    const created = (await ok(w, 'create_goal', create)).goal;
    assert.equal(created.assignedMemberId, null);
    assert.equal((await db.goal.findUnique({ where: { id: created.id } })).mcpTeamId, teamA.id);
    assert.equal((await ok(w, 'create_goal', create)).applied, false);
    await ok(w, 'update_goal', write(unassigned, { title: 'Worker edits unassigned' }));
    await ok(o, 'update_goal', write(theirs, { title: 'Orchestrator edits other assignment' }));
    await ok(w, 'set_goal_status', write(mine, { status: 'completed' }));
    const add = write(mine, { title: 'Task' });
    const task = (await ok(w, 'add_goal_task', add)).goal.details.tasks[0];
    await denied(w, 'update_goal_task', write(unassigned, { taskId: task.id, completed: true }));
    await ok(w, 'update_goal_task', write(mine, { taskId: task.id, completed: true }));
    await ok(w, 'remove_goal_task', write(mine, { taskId: task.id }));
    assert.equal((await db.task.count({ where: { id: task.id } })), 0);
    await ok(w, 'assign_goal', write(unassigned, { memberId: worker.id }));
    await ok(w, 'assign_goal', write(unassigned, { memberId: null }));
    await ok(o, 'assign_goal', write(mine, { memberId: coworker.id }));
    await denied(w, 'add_goal_task', add); // prior success must not leak after reassignment
    await denied(w, 'get_goal', { goalId: mine.id });
    assert.equal((await ok(o, 'get_goal', { goalId: mine.id })).goal.assignedMemberId, coworker.id);
    await ok(h, 'add_goal_task', add); // Same client request ID, separate human mutation namespace.
    assert.equal((await ok(h, 'update_goal', write(personal, { title: 'Owner edits personal goal' }))).goal.title,
      'Owner edits personal goal');
    await db.goalMcpMember.update({ where: { id: worker.id }, data: { revokedAt: new Date() } });
    await assert.rejects(connect(workerToken), /401/);
    await assert.rejects(connect(await grant(orch, ['goals:write'], new Date(0))), /401/);
    const revoked = await grant(orch);
    await db.goalMcpGrant.update({ where: { tokenHash: hashMcpToken(revoked) }, data: { revokedAt: new Date() } });
    await assert.rejects(connect(revoked), /401/);
    console.log('PASS: HTTP MCP discovery, scoped reads and writes, nested relationships, tasks, assignment, replay, revocation and personal parity');
  } finally {
    await Promise.allSettled(clients.map(c => c.close()));
    if (app) await app.close();
    await db.$disconnect();
  }
}
main().catch(error => {
  // Log assertion or HTTP status without dumping request options or fixture credentials.
  console.error(String(error));
  process.exitCode = 1;
});
