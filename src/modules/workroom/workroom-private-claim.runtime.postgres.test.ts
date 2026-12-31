import { expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../config/prisma.service';
import { ombCandidates } from '../mcp/omb-candidates';
import { ownerLinks } from '../mcp/project-links';
import { deriveWorkroomPilotOwnerPin, deriveWorkroomPilotTeamPin } from '../mcp/workroom-pilot-comparison';
import { createWorkroomPrivateClaimClient } from './workroom-private-claim-transport';
import { startProtectedWorkroomClaim } from './workroom-private-claim.runtime';
import { startWorkroomPrivateOmbListener } from './workroom-private-omb-claim';

const url = process.env.WORKROOM_TEST_DATABASE_URL;
test.skipIf(!url)('only the exact serving launcher binds; local consent admits claim and shutdown closes the socket', async () => {
  const db = new PrismaService({ datasourceUrl: url });
  const dir = await mkdtemp(join(tmpdir(), 'neon-claim-launch-'));
  const socketPath = join(dir, 'claim.sock'), lookupSocketPath = join(dir, 'lookup.sock');
  const ombSocketPath = join(dir, 'omb.sock'), file = join(dir, 'serving.json'), bindings = join(dir, 'bindings.json');
  const bearer = randomBytes(32).toString('base64url');
  const ownerId = randomUUID(), issuer = 'fixture-' + randomUUID(), subject = 'worker';
  const discord = { guildId: '100000000000000001', parentId: '100000000000000002', conversationId: '100000000000000003',
    senderId: '100000000000000004', accountId: 'fixture' };
  const route = { instance: 'fixture-omb', boardId: 'board', publisherId: 'publisher', assigneeId: 'worker' };
  let lookups = 0, observed = 0, dispatched = 0;
  const lookupServer = createServer((req, res) => {
    lookups++;
    if (req.method !== 'POST' || req.url !== '/v1/discord-conversation-principal'
      || req.headers.authorization !== 'Bearer ' + bearer) { res.writeHead(403).end(); return; }
    req.resume().once('end', () => res.writeHead(200).end(JSON.stringify({
      conversationId: discord.conversationId, principalId: subject,
    })));
  });
  let omb: Awaited<ReturnType<typeof startWorkroomPrivateOmbListener>> | undefined;
  let service: Awaited<ReturnType<typeof startProtectedWorkroomClaim>>;
  try {
    await db.user.create({ data: { id: ownerId, email: ownerId + '@example.invalid', name: 'Fixture' } });
    const project = await db.workroomProject.create({ data: {
      ownerId, title: 'Fixture project', outcome: 'Fixture', repositoryId: 'fixture-repo',
    } });
    const team = await db.goalMcpTeam.create({ data: { ownerId } });
    const member = await db.goalMcpMember.create({ data: { teamId: team.id, issuer, subject, role: 'worker' } });
    const task = await db.workroomTask.create({ data: {
      projectId: project.id, title: 'Fixture task', acceptance: 'Fixture', issueNumber: 1,
    } });
    await db.workroomDeliveryReceipt.create({ data: {
      claimKey: randomUUID(), taskId: task.id, repositoryId: 'fixture-repo', issueNumber: 1,
      ombInstance: route.instance, boardId: route.boardId, assigneeId: route.assigneeId,
      publisherId: route.publisherId, attempts: 1, ombThreadId: 'fixture-thread',
    } });
    const comparisonScope = { issuer, conversationId: discord.conversationId, salt: randomBytes(32).toString('base64url') };
    const comparison = { ...comparisonScope, ownerPin: deriveWorkroomPilotOwnerPin(comparisonScope, ownerId) };
    const settings = {
      WORKROOM_PROJECTS_ENABLED: 'true', WORKROOM_AGENT_READS_ENABLED: 'true', WORKROOM_CLAIM_GRANT_ENABLED: 'true',
      WORKROOM_AGENT_WRITES_ENABLED: 'false', WORKROOM_OWNER_PAIRING_ENABLED: 'false', WORKROOM_AGENT_ISSUER: issuer,
      WORKROOM_PILOT_DISCORD_THREAD_ID: discord.conversationId, WORKROOM_CLAIM_DISCORD_THREAD_ID: discord.conversationId,
      WORKROOM_PILOT_PIN_SALT: comparison.salt, WORKROOM_PILOT_OWNER_PIN: comparison.ownerPin,
      WORKROOM_OMB_LOOKUP_SOCKET: lookupSocketPath, WORKROOM_OMB_BINDINGS_FILE: bindings,
    };
    const config = new ConfigService(settings);
    const lookup = ombCandidates(config);
    const env = { PORT: '3001', WORKROOM_PAIRING_PROCESS_ROLE: 'serving', WORKROOM_CLAIM_SERVING_FILE: file };
    const start = () => startProtectedWorkroomClaim(db, config, lookup, env);
    expect(await start()).toBeUndefined();
    await writeFile(file, 'Not JSON', { mode: 0o600 });
    expect(await startProtectedWorkroomClaim(db, config, lookup, { ...env, PORT: '3002' })).toBeUndefined();
    expect(await startProtectedWorkroomClaim(db, config, lookup, { ...env, WORKROOM_PAIRING_PROCESS_ROLE: 'probe' }))
      .toBeUndefined();
    expect(lookups).toBe(0);
    await expect(lstat(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
    const policy = { ...discord, issuer, subject, projectId: project.id, syntheticTaskId: task.id, route };
    await writeFile(file, JSON.stringify({
      version: 1, socketPath, ombSocketPath, lookupSocketPath, comparisonKey: randomBytes(32).toString('hex'), policy,
    }));
    await writeFile(bindings, JSON.stringify({
      version: 'neon-workroom-pilot-v1', issuer, bearer, teams: [{
        ownerPin: comparison.ownerPin, teamPin: deriveWorkroomPilotTeamPin(comparison, ownerId, team.id),
        validUntil: new Date(Date.now() + 30 * 60_000).toISOString(), links: [{ conversationId: discord.conversationId, subject }],
      }],
    }), { mode: 0o600 });
    await new Promise<void>(resolve => lookupServer.listen(lookupSocketPath, resolve));
    omb = await startWorkroomPrivateOmbListener({
      socketPath: ombSocketPath,
      isPinned(pin) {
        observed++;
        const refs = JSON.stringify(pin);
        expect(refs).not.toContain(ownerId);
        expect(refs).not.toContain(team.id);
        expect(refs).not.toContain(member.id);
        return pin.taskId === task.id && pin.threadId === 'fixture-thread';
      },
      async claim(_pin, dispatchCheck, assertOpen) {
        const fence = await dispatchCheck();
        assertOpen();
        fence();
        dispatched++;
        return 'new';
      },
    });
    config.set('WORKROOM_AGENT_WRITES_ENABLED', 'true');
    await expect(start()).rejects.toThrow('Protected Workroom claim startup unavailable');
    expect(lookups).toBe(0);
    config.set('WORKROOM_AGENT_WRITES_ENABLED', 'false');
    config.set('WORKROOM_OWNER_PAIRING_ENABLED', 'true');
    await expect(start()).rejects.toThrow('Protected Workroom claim startup unavailable');
    expect(lookups).toBe(0);
    config.set('WORKROOM_OWNER_PAIRING_ENABLED', 'false');
    service = await start();
    expect(service).toBeDefined();
    expect((await lstat(socketPath)).mode & 0o777).toBe(0o600);

    const links = ownerLinks(db, lookup, issuer, () => discord.conversationId);
    const selection = { projectId: project.id, memberId: member.id };
    const review = await links.review(ownerId, selection);
    const { grantId } = await links.confirm(ownerId, { reviewId: review.reviewId, action: 'allow_project_reads' });
    const scope = { ...discord, issuer, subject, projectId: project.id, grantId, runId: randomUUID(), capability: 'neon-workroom' as const };
    const input = { taskId: task.id, expectedRevision: task.revision };
    const client = createWorkroomPrivateClaimClient(socketPath);
    const live = () => {};
    expect(await client.claim(scope, input, live)).toBeNull();
    expect(observed).toBe(0);
    const claimReview = await links.reviewClaim(ownerId, { ...selection, grantId });
    await links.confirmClaim(ownerId, { reviewId: claimReview.reviewId, action: 'allow_project_claim' });
    expect(await client.canClaim(scope, live)).toBe(true);
    expect(await client.claim({ ...scope, parentId: '100000000000000005' }, input, live)).toBeNull();
    expect(observed).toBe(0);
    expect((await client.claim(scope, input, live))?.id).toBe(task.id);
    expect(dispatched).toBe(1);
    const observedBeforeReenrollment = observed;
    await db.goalMcpMember.update({
      where: { id: member.id }, data: { enrollmentVersion: { increment: 1 } },
    });
    expect(await client.canClaim(scope, live)).toBe(false);
    expect(await client.claim(scope, input, live)).toBeNull();
    expect(observed).toBe(observedBeforeReenrollment);
    expect(dispatched).toBe(1);
    await links.revokeClaim(ownerId, { grantId, projectId: project.id, action: 'revoke_project_claim' });
    expect(await client.claim(scope, input, live)).toBeNull();
    expect(dispatched).toBe(1);
    await service!.close();
    service = undefined;
    await expect(lstat(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await service?.close();
    await omb?.close();
    if (lookupServer.listening) await new Promise<void>(resolve => lookupServer.close(() => resolve()));
    await db.$disconnect();
    await rm(dir, { force: true, recursive: true });
  }
});
