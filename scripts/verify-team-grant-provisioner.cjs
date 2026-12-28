// Requires compiled Service and a migrated, disposable loopback test database.
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { ConfigService } = require('@nestjs/config');
const { ExpressAdapter } = require('@nestjs/platform-express');
const src = '../dist/src';
const { PrismaService } = require(src + '/config/prisma.service');
const { McpAuthGuard } = require(src + '/modules/mcp/mcp-auth.guard');
const { McpController } = require(src + '/modules/mcp/mcp.controller');
const { McpOAuthService } = require(src + '/modules/mcp/mcp-oauth.service');
const { McpServerFactory } = require(src + '/modules/mcp/mcp-server.factory');
const { GoalApplicationService } = require(src + '/modules/goals/application/goal-application.service');
const { WishlistService } = require(src + '/modules/wishlist/wishlist.service');
const { TodosService } = require(src + '/modules/todos/todos.service');
const { createTeamGoalSharing } = require(src + '/modules/mcp/team-goal-sharing');
const { createTeamGrantProvisioner, TEAM_GRANT_MAX_SECONDS } = require(src + '/modules/mcp/team-grant-provisioner');

let phase = 'database safety check';
const secrets = new Map();
const output = [];
const stdout = process.stdout.write;
const stderr = process.stderr.write;
process.stdout.write = process.stderr.write = (chunk, encoding, callback) => {
  output.push(String(chunk));
  if (typeof encoding === 'function') encoding();
  if (typeof callback === 'function') callback();
  return true;
};

async function main() {
  const url = new URL(process.env.TEAM_GRANT_TEST_DATABASE_URL ?? '');
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.host, '127.0.0.1:32772');
  assert.equal(url.pathname, '/neon_team_grant_provision_test');
  const db = new PrismaService({ datasourceUrl: url.href });
  const config = new ConfigService({ MCP_ENABLED: 'true', MCP_TEAM_GRANTS_ENABLED: 'true', MCP_PERSONAL_GRANTS_ENABLED: 'true' });
  class Harness {}
  Module({
    controllers: [McpController],
    providers: [
      { provide: PrismaService, useValue: db },
      { provide: ConfigService, useValue: config },
      { provide: McpOAuthService, useValue: new McpOAuthService(config, db, undefined) },
      McpAuthGuard, McpServerFactory, GoalApplicationService, WishlistService, TodosService,
    ],
  })(Harness);
  let app;
  try {
    phase = 'seed synthetic users and membership';
    app = await NestFactory.create(Harness, new ExpressAdapter(), { logger: false, abortOnError: false });
    app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1');
    const endpoint = new URL('/api/mcp', await app.getUrl());
    const mcp = async (token, method, params) => {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + token, 'content-type': 'application/json',
          accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-03-26',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const raw = await response.text();
      const payload = response.ok
        ? JSON.parse(response.headers.get('content-type')?.includes('text/event-stream')
          ? raw.split('\n').find(line => line.startsWith('data: ')).slice(6) : raw)
        : null;
      return { status: response.status, result: payload?.result };
    };
    const call = (token, name, args = {}) => mcp(token, 'tools/call', { name, arguments: args });
    const user = () => db.user.create({ data: { email: randomUUID() + '@example.test', name: 'Synthetic test' } });
    const [owner, other] = await Promise.all([user(), user()]);
    const team = await db.goalMcpTeam.create({ data: { ownerId: owner.id } });
    const sibling = await db.goalMcpTeam.create({ data: { ownerId: owner.id } });
    const identity = { issuer: 'https://issuer.example.test', subject: 'synthetic-agent' };
    const exact = { ...identity, ownerId: owner.id, teamId: team.id };
    const enrollment = { ...exact, revokedAt: null, validUntil: new Date(Date.now() + 60_000) };
    const approvals = new Map();
    const proof = (record) => {
      const handle = Symbol();
      approvals.set(handle, record);
      return handle;
    };
    const issue = (overrides = {}) => proof({
      ...exact, validUntil: new Date(Date.now() + 30_000), action: 'issue',
      scope: 'goals:read', lifetimeSeconds: 120, ...overrides,
    });
    const revoke = (grantId, overrides = {}) => proof({
      grantId, ownerId: owner.id, teamId: team.id,
      validUntil: new Date(Date.now() + 30_000), action: 'revoke', ...overrides,
    });
    const enroll = (overrides = {}) => proof({
      ...exact, action: 'enroll_member', expectedVersion: null,
      validUntil: new Date(Date.now() + 30_000), ...overrides,
    });
    const revokeMember = (expectedVersion, overrides = {}) => proof({
      ...exact, action: 'revoke_member', expectedVersion,
      validUntil: new Date(Date.now() + 30_000), ...overrides,
    });
    let enrollments = [enrollment];
    let sinkMode = 'ok';
    let sinkCalls = 0;
    const service = createTeamGrantProvisioner(db, {
      async verifyOwnerAuthorization(handle) { return approvals.get(handle) ?? null; },
      async resolveEnrollments() { return enrollments; },
      async putSecret(destination, token) {
        sinkCalls++;
        assert.deepEqual(destination, { ...exact, grantId: destination.grantId });
        secrets.set(destination.grantId, token);
        assert.equal((await call(token, 'get_team_goal_context')).status, 401);
        if (sinkMode === 'fail') throw new Error(token);
        if (sinkMode === 'revoke') assert.equal(await service.revoke(revoke(destination.grantId)), true);
        if (sinkMode === 'reenroll') {
          assert.equal(await service.revokeMember(revokeMember(1)), true);
          await service.enrollMember(enroll({ expectedVersion: 2, role: 'orchestrator' }));
        }
      },
    });
    const denied = (p) => assert.rejects(p, { code: 'not_authorized' });

    phase = 'owner-authorized enrollment by exact identity and default role';
    await denied(service.enrollMember({ verified: true, ...exact, role: 'orchestrator' }));
    await denied(service.enrollMember(enroll({ validUntil: new Date(0) })));
    await denied(service.enrollMember(enroll({ role: 'admin' })));
    await denied(service.enrollMember(enroll({ expectedVersion: 0 })));
    await denied(service.enrollMember(enroll({ teamId: sibling.id })));
    await denied(service.enrollMember(enroll({ issuer: identity.issuer + '/' })));
    await denied(service.enrollMember(enroll({ subject: 'Synthetic-agent' })));
    enrollments = [{ ...enrollment, ownerId: other.id }];
    await denied(service.enrollMember(enroll({ ownerId: other.id })));
    for (const candidates of [
      [], [enrollment, { ...enrollment }], [{ ...enrollment, revokedAt: new Date() }],
      [{ ...enrollment, validUntil: new Date(0) }],
    ]) {
      enrollments = candidates;
      await denied(service.enrollMember(enroll()));
    }
    enrollments = [enrollment];
    await denied(service.issue(issue())); // Valid enrollment alone is not MCP membership.
    assert.equal(await db.goalMcpMember.count({ where: { teamId: { in: [team.id, sibling.id] } } }), 0);
    const firstApproval = enroll();
    const member = await service.enrollMember(firstApproval);
    assert.equal(member.role, 'worker');
    assert.equal(member.enrollmentVersion, 0);
    await denied(service.enrollMember(firstApproval));
    await denied(service.enrollMember(enroll({ expectedVersion: 0, role: 'orchestrator' })));

    phase = 'unverified, ambiguous and out-of-scope issuance';
    await denied(service.issue({ verified: true, ...exact, role: 'orchestrator' }));
    await denied(service.issue(issue({ validUntil: new Date(0) })));
    await denied(service.issue(issue({ scope: 'admin' })));
    await denied(service.issue(issue({ lifetimeSeconds: TEAM_GRANT_MAX_SECONDS + 1 })));
    await denied(service.issue(issue({ issuer: identity.issuer + '/' })));
    await denied(service.issue(issue({ subject: 'Synthetic-agent' })));
    await denied(service.issue(issue({ teamId: sibling.id })));
    await denied(service.issue(issue({ ownerId: other.id })));
    for (const candidates of [
      [], [enrollment, { ...enrollment }], [{ ...enrollment, revokedAt: new Date() }],
      [{ ...enrollment, validUntil: new Date(0) }], [{ ...enrollment, ownerId: other.id }],
    ]) {
      enrollments = candidates;
      await denied(service.issue(issue()));
    }
    enrollments = [{ ...enrollment, ownerId: other.id }];
    await denied(service.issue(issue({ ownerId: other.id }))); // DB owner mismatch even if upstream matches
    enrollments = [{ ...enrollment, subject: 'not-a-member' }];
    await denied(service.issue(issue({ subject: 'not-a-member' })));
    enrollments = [enrollment];
    assert.equal(sinkCalls, 0);
    assert.equal(await db.goalMcpGrant.count({ where: { memberId: member.id } }), 0);

    phase = 'real MCP scope and hash-only persistence';
    const grant = await service.issue(issue());
    const bearer = secrets.get(grant.grantId);
    assert.match(bearer, /^ngteam_[a-zA-Z0-9_-]{43}$/);
    assert.equal(grant.expiresAt.getTime(), enrollment.validUntil.getTime());
    assert.equal(grant.role, 'worker');
    assert.ok(!JSON.stringify(grant).includes(bearer));
    const row = await db.goalMcpGrant.findUniqueOrThrow({ where: { id: grant.grantId } });
    assert.equal(row.tokenHash, createHash('sha256').update(bearer).digest('hex'));
    assert.deepEqual(row.scopes, ['goals:read']);
    assert.ok(!JSON.stringify(row).includes(bearer));
    const context = await call(bearer, 'get_team_goal_context');
    assert.equal(context.status, 200);
    assert.equal(context.result.structuredContent.memberId, member.id);
    assert.equal(context.result.structuredContent.teamId, team.id);
    assert.equal(context.result.structuredContent.role, 'worker');
    assert.equal((await call(bearer, 'assign_goal')).status, 403);
    const listed = await mcp(bearer, 'tools/list');
    assert.equal(listed.status, 200);
    assert.ok(!listed.result.tools.some(tool => /provision|revoke|todo|wishlist/.test(tool.name)));

    phase = 'grant revocation and expiry over HTTP';
    assert.equal(await service.revoke(revoke(grant.grantId, { teamId: sibling.id })), false);
    assert.equal(await service.revoke(revoke(grant.grantId, { ownerId: other.id })), false);
    await denied(service.revoke(issue()));
    assert.equal((await call(bearer, 'get_team_goal_context')).status, 200);
    enrollments = []; // Losing enrollment must not stop the owner from revoking.
    assert.equal(await service.revoke(revoke(grant.grantId)), true);
    assert.equal(await service.revoke(revoke(grant.grantId)), false);
    assert.equal((await call(bearer, 'get_team_goal_context')).status, 401);
    enrollments = [enrollment];
    const write = await service.issue(issue({ scope: 'goals:write' }));
    const writable = secrets.get(write.grantId);
    assert.ok((await mcp(writable, 'tools/list')).result.tools.some(tool => tool.name === 'assign_goal'));
    assert.equal((await call(writable, 'get_team_goal_context')).status, 200);
    const goalData = { title: 'Synthetic goal', description: '', type: 'action', userId: owner.id,
      actionData: { create: {} } };
    const shared = await db.goal.create({ data: { ...goalData, mcpTeamId: team.id, mcpAssigneeId: member.id } });
    const personal = await db.goal.create({ data: goalData });
    const writeGoal = goalId => call(writable, 'update_goal', {
      goalId, title: 'Updated via issued grant', clientRequestId: randomUUID(),
    });
    assert.equal((await writeGoal(shared.id)).result.isError, undefined);
    assert.equal((await writeGoal(personal.id)).result.isError, true);
    const untouched = await db.goal.findUniqueOrThrow({ where: { id: personal.id } });
    assert.equal(untouched.mcpTeamId, null);
    assert.equal(untouched.title, 'Synthetic goal');
    await db.goalMcpGrant.update({ where: { id: write.grantId }, data: { expiresAt: new Date(0) } });
    assert.equal((await call(writable, 'get_team_goal_context')).status, 401);

    phase = 'owner-approved single goal sharing and access withdrawal';
    const sharing = createTeamGoalSharing(db, async handle => approvals.get(handle) ?? null);
    const snapshot = id => db.goal.findUniqueOrThrow({ where: { id } });
    const approve = (action, goal, overrides = {}) => proof({
      action, ownerId: owner.id, teamId: team.id, goalId: goal.id,
      expectedVersion: goal.mcpSharingVersion, expectedUpdatedAt: goal.updatedAt,
      validUntil: new Date(Date.now() + 30_000), ...overrides,
    });
    const workerWrite = secrets.get((await service.issue(issue({ scope: 'goals:write' }))).grantId);
    await denied(service.enrollMember(enroll({ subject: 'sharing-orchestrator', role: 'orchestrator' })));
    const orchSubject = 'sharing-orchestrator';
    const orchExact = { ...exact, subject: orchSubject };
    const orchService = createTeamGrantProvisioner(db, {
      async verifyOwnerAuthorization(handle) { return approvals.get(handle) ?? null; },
      async resolveEnrollments() { return [{ ...enrollment, subject: orchSubject }]; },
      async putSecret(destination, token) {
        assert.deepEqual(destination, { ...orchExact, grantId: destination.grantId });
        secrets.set(destination.grantId, token);
      },
    });
    const orchMember = await orchService.enrollMember(enroll({ subject: orchSubject, role: 'orchestrator' }));
    assert.equal(orchMember.role, 'orchestrator');
    const orchWrite = secrets.get((await orchService.issue(issue({ subject: orchSubject, scope: 'goals:write' }))).grantId);
    const personToken = 'ngmcp_' + randomBytes(32).toString('base64url');
    await db.mcpPersonalGrant.create({ data: {
      userId: owner.id, name: 'Synthetic owner', scopes: ['goals:write'], expiresAt: enrollment.validUntil,
      tokenHash: createHash('sha256').update(personToken).digest('hex'),
    } });
    const parent = await db.goal.create({ data: {
      title: 'Private parent', description: '', type: 'group', userId: owner.id, groupData: { create: {} },
    } });
    const candidate = await db.goal.create({ data: { ...goalData, parentGoalId: parent.id } });
    const neighbor = await db.goal.create({ data: { ...goalData, parentGoalId: parent.id } });
    const foreign = await db.goal.create({ data: { ...goalData, userId: other.id } });
    const originalNeighbors = await Promise.all([parent.id, neighbor.id, foreign.id, shared.id].map(snapshot));
    const goalArgs = { goalId: candidate.id };
    const visible = async (token, args = goalArgs) => {
      const { result } = await call(token, 'get_goal', args);
      assert.equal(result.isError, undefined);
      return result.structuredContent.goal;
    };
    const hidden = async (token, name = 'get_goal', args = goalArgs) => {
      const { result } = await call(token, name, args);
      assert.equal(result.isError, true);
    };
    for (const token of [workerWrite, orchWrite]) await hidden(token);
    assert.equal((await visible(personToken)).parentGoalId, parent.id);
    assert.equal(await sharing.apply({ verified: true, action: 'share', goalId: candidate.id }), false);
    for (const bad of [
      approve('share', candidate, { validUntil: new Date(0) }),
      approve('share', candidate, { expectedUpdatedAt: new Date(0) }),
      approve('share', candidate, { teamId: randomUUID() }),
      approve('share', candidate, { ownerId: other.id }),
      approve('share', foreign),
      approve('unshare', candidate),
    ]) assert.equal(await sharing.apply(bad), false);
    for (const token of [workerWrite, orchWrite]) {
      const tools = (await mcp(token, 'tools/list')).result.tools;
      assert.ok(!tools.some(tool => /share.*goal|goal.*shar/.test(tool.name)));
    }
    const preEditApproval = approve('share', candidate);
    const ownerEdit = await call(personToken, 'update_goal', {
      ...goalArgs, title: 'Personally edited', clientRequestId: randomUUID(),
    });
    assert.equal(ownerEdit.result.isError, undefined);
    assert.equal(await sharing.apply(preEditApproval), false);
    const shareApproval = approve('share', await snapshot(candidate.id));
    assert.deepEqual((await Promise.all([sharing.apply(shareApproval), sharing.apply(shareApproval)])).sort(), [false, true]);
    let state = await snapshot(candidate.id);
    assert.equal(state.mcpTeamId, team.id);
    assert.equal(state.mcpAssigneeId, null);
    assert.equal(state.mcpSharingVersion, 1);
    assert.equal(await sharing.apply(approve('share', state, { teamId: sibling.id })), false);
    assert.equal(await sharing.apply(approve('unshare', state, { teamId: sibling.id })), false);
    for (const token of [workerWrite, orchWrite]) {
      assert.equal((await visible(token)).parentGoalId, null);
      await hidden(token, 'get_goal', { goalId: neighbor.id });
    }
    const assign = await call(workerWrite, 'assign_goal', { ...goalArgs, memberId: member.id, clientRequestId: randomUUID() });
    assert.equal(assign.result.isError, undefined);
    const add = { ...goalArgs, title: 'Keep this task', clientRequestId: randomUUID() };
    const added = await call(workerWrite, 'add_goal_task', add);
    assert.equal(added.result.isError, undefined);
    const task = added.result.structuredContent.goal.details.tasks[0];
    state = await snapshot(candidate.id);
    assert.equal(state.mcpAssigneeId, member.id);
    assert.equal((await visible(orchWrite)).details.tasks[0].id, task.id);
    const unshareApproval = approve('unshare', state);
    assert.equal(await sharing.apply(unshareApproval), true);
    state = await snapshot(candidate.id);
    assert.equal(state.mcpTeamId, null);
    assert.equal(state.mcpAssigneeId, null);
    assert.equal(state.mcpSharingVersion, 2);
    assert.equal(state.parentGoalId, parent.id);
    for (const token of [workerWrite, orchWrite]) {
      await hidden(token);
      const listed = await call(token, 'list_goals');
      assert.equal(listed.result.isError, undefined);
      assert.ok(!listed.result.structuredContent.goals.some(goal => goal.id === candidate.id));
      await hidden(token, 'update_goal_task', { ...goalArgs, taskId: task.id, completed: true, clientRequestId: randomUUID() });
      await hidden(token, 'add_goal_task', add); // includes the worker's formerly successful replay
    }
    const owned = await visible(personToken);
    assert.equal(owned.parentGoalId, parent.id);
    assert.equal(owned.title, 'Personally edited');
    assert.equal(owned.details.tasks[0].id, task.id);
    assert.equal(owned.details.tasks[0].completed, false);
    assert.equal(await sharing.apply(shareApproval), false); // Same state as before the first share, different generation.
    assert.equal(await sharing.apply(approve('share', state)), true);
    assert.equal(await sharing.apply(unshareApproval), false); // Team is the same again, but the approval is stale.
    assert.equal(await sharing.apply(approve('unshare', await snapshot(candidate.id))), true);
    assert.deepEqual(await Promise.all([parent.id, neighbor.id, foreign.id, shared.id].map(snapshot)), originalNeighbors);

    phase = 'sink failure redaction and revoke before activation';
    sinkMode = 'fail';
    let failedId;
    await assert.rejects(service.issue(issue()), error => {
      failedId = error.grantId;
      const secret = secrets.get(failedId);
      return error.code === 'secret_delivery_failed' && secret
        && !String(error.stack).includes(secret) && error.cause === undefined;
    });
    assert.equal((await call(secrets.get(failedId), 'get_team_goal_context')).status, 401);
    sinkMode = 'revoke';
    await assert.rejects(service.issue(issue()), { code: 'activation_failed' });
    assert.equal((await call([...secrets.values()].at(-1), 'get_team_goal_context')).status, 401);

    phase = 'membership revoke and re-enroll without reviving a live grant';
    sinkMode = 'ok';
    const original = await service.issue(issue());
    const originalToken = secrets.get(original.grantId);
    assert.equal((await call(originalToken, 'get_team_goal_context')).status, 200);
    await denied(service.revokeMember({ verified: true, ...exact, expectedVersion: 0 }));
    assert.equal(await service.revokeMember(revokeMember(0, { ownerId: other.id })), false);
    assert.equal(await service.revokeMember(revokeMember(0, { teamId: sibling.id })), false);
    enrollments = [];
    assert.equal(await service.revokeMember(revokeMember(0)), true);
    assert.equal(await service.revokeMember(revokeMember(0)), false);
    assert.equal((await call(originalToken, 'get_team_goal_context')).status, 401);
    await denied(service.enrollMember(enroll({ expectedVersion: 1 })));
    enrollments = [enrollment];
    await denied(service.issue(issue())); // Valid upstream identity cannot mint while locally revoked.
    await denied(service.enrollMember(firstApproval));
    await denied(service.enrollMember(enroll({ expectedVersion: 0 })));
    const renewed = await service.enrollMember(enroll({ expectedVersion: 1, role: 'orchestrator' }));
    assert.equal(renewed.id, member.id);
    assert.equal(renewed.role, 'orchestrator');
    assert.equal(renewed.enrollmentVersion, 1);
    assert.equal(await service.revokeMember(revokeMember(0)), false);
    const rowAfter = await db.goalMcpMember.findUniqueOrThrow({ where: { id: renewed.id } });
    assert.equal(rowAfter.issuer, identity.issuer);
    assert.equal(rowAfter.subject, identity.subject);
    assert.equal((await db.goal.findUniqueOrThrow({ where: { id: shared.id } })).mcpAssigneeId, member.id);
    assert.equal((await call(originalToken, 'get_team_goal_context')).status, 401);
    const reissued = await service.issue(issue());
    const reissuedToken = secrets.get(reissued.grantId);
    const after = await call(reissuedToken, 'get_team_goal_context');
    assert.equal(after.status, 200);
    assert.equal(after.result.structuredContent.role, 'orchestrator');
    assert.equal(after.result.structuredContent.memberId, member.id);

    phase = 'in-flight issue across a revoke and re-enrollment with unchanged role';
    sinkMode = 'reenroll';
    await assert.rejects(service.issue(issue()), { code: 'activation_failed' });
    assert.equal((await call([...secrets.values()].at(-1), 'get_team_goal_context')).status, 401);
    assert.equal((await call(reissuedToken, 'get_team_goal_context')).status, 401);
    assert.equal((await call(originalToken, 'get_team_goal_context')).status, 401);
  } finally {
    if (app) await app.close();
    await db.$disconnect();
  }
}

main().then(() => {
  phase = 'plaintext log check';
  assert.ok(!output.join('').includes('ngteam_'));
}).then(() => {
  stdout.call(process.stdout, 'PASS: owner-approved enrollment/roles, grant issuance/revocation, re-enrollment, in-flight grant invalidation and single goal share/unshare (real MCP, isolated PostgreSQL)\n');
}).catch(() => {
  stderr.call(process.stderr, 'FAIL: team grant provisioning verification at ' + phase + '\n');
  process.exitCode = 1;
}).finally(() => {
  process.stdout.write = stdout;
  process.stderr.write = stderr;
});
