import 'reflect-metadata';
import { expect, test } from 'bun:test';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../../config/prisma.service';
import { TEAM_CANDIDATES } from '../mcp/team-access.controller';
import { WorkroomAgentReadsController } from './workroom-agent-reads.controller';
import { filingDigest } from './workroom-agent-filing';

const url = process.env.WORKROOM_TEST_DATABASE_URL;
test.skipIf(!url)('signed project filing is opt-in, attributed and safe to retry', async () => {
  const db = new PrismaClient({ datasourceUrl: url });
  const pair = () => generateKeyPairSync('rsa', { modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const read = pair(), write = pair();
  const issuer = randomUUID(), subject = 'worker', conversationId = '123456789123456789';
  const ownerId = randomUUID();
  let beforePin = async () => {};
  const settings = new ConfigService({ WORKROOM_PROJECTS_ENABLED: 'true', WORKROOM_AGENT_READS_ENABLED: 'true',
    WORKROOM_AGENT_WRITES_ENABLED: 'false', WORKROOM_AGENT_CREATION_ENABLED: 'true', WORKROOM_AGENT_ISSUER: issuer,
    WORKROOM_AGENT_READ_VERIFY_KEY: read.publicKey, WORKROOM_AGENT_CREATE_VERIFY_KEY: write.publicKey });
  @Module({ controllers: [WorkroomAgentReadsController], providers: [
    { provide: ConfigService, useValue: settings }, { provide: PrismaService, useValue: db },
    { provide: TEAM_CANDIDATES, useValue: async (owner: string, teamId: string) => {
      await beforePin();
      return [{ ownerId: owner, teamId, issuer, subject, conversationId, validUntil: new Date(Date.now() + 30000) }];
    } },
  ] })
  class Fixture {}
  const app = await NestFactory.create(Fixture, { logger: false, abortOnError: false });
  try {
    await db.user.create({ data: { id: ownerId, email: ownerId + '@example.invalid', name: 'Fixture' } });
    const team = await db.goalMcpTeam.create({ data: { ownerId } });
    const member = await db.goalMcpMember.create({ data: { teamId: team.id, issuer, subject, role: 'worker' } });
    const project = () => db.workroomProject.create({ data: { ownerId, title: 'Fixture', outcome: 'Test',
      epics: { create: { key: 'TRUST', title: 'Trust', summary: 'Safety', criteria: [] } } }, include: { epics: true } });
    const a = await project(), b = await project();
    const grant = await db.workroomAgentGrant.create({ data: { projectId: a.id, issuer, subject, canReadTasks: true,
      discordConversationId: conversationId, ownerReadConversationId: conversationId, ownerReadMemberId: member.id,
      ownerReadEnrollmentVersion: member.enrollmentVersion, expiresAt: new Date(Date.now() + 60000) } });
    await app.listen(0, '127.0.0.1');
    const base = await app.getUrl();
    const scope = { projectId: a.id, grantId: grant.id };
    const body = { title: 'One', acceptance: 'x'.repeat(5000), points: 3, requestId: 'case-1', epicId: a.epics[0].id };
    async function call(op: string, input = body, key = op === 'create' ? write : read, payload: unknown = input) {
      const iat = Math.floor(Date.now() / 1000);
      const create = op === 'create';
      const claim = create ? { write: { op, ...scope, bodySha256: filingDigest(input) } }
        : { read: op === 'discover' ? { op } : { op, ...scope, key: 'TRUST' } };
      const token = new JwtService({ privateKey: key.privateKey }).sign({ iss: issuer, sub: subject, conversationId,
        aud: 'neon-workroom-agent-' + (create ? 'write' : 'read'), iat, exp: iat + 15, ...claim }, { algorithm: 'RS256' });
      return fetch(base + '/workroom/agent/' + (create ? 'create' : 'read'), {
        method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: create ? JSON.stringify(payload) : undefined,
      });
    }
    expect(await (await call('discover')).json()).toEqual(scope);
    expect((await call('create')).status).toBe(404);
    expect((await call('epic')).status).toBe(404);
    await db.workroomAgentGrant.update({ where: { id: grant.id }, data: { canCreateTasks: true } });
    settings.set('WORKROOM_AGENT_CREATION_ENABLED', 'false');
    expect((await call('create')).status).toBe(404);
    expect(await (await call('discover')).json()).toEqual(scope);
    settings.set('WORKROOM_AGENT_CREATION_ENABLED', 'true');
    expect(await (await call('discover')).json()).toEqual({ ...scope, canCreateTasks: true });
    expect(await (await call('epic')).json()).toEqual({ epic: { id: body.epicId, projectId: a.id, key: 'TRUST', title: 'Trust' } });
    expect((await call('create', body, read)).status).toBe(401);
    expect((await call('create', body, write, { ...body, title: 'altered' })).status).toBe(401);
    expect((await call('create', body, write, { ...body, assigneeId: grant.id })).status).toBe(401);
    expect((await call('create', { ...body, epicId: b.epics[0].id })).status).toBe(404);
    const [one, two] = await Promise.all([call('create'), call('create')]);
    expect(one.status).toBe(200);
    expect(one.headers.get('cache-control')).toBe('private, no-store');
    expect(await one.json()).toEqual(await two.json());
    expect((await call('create', { ...body, title: 'Different' })).status).toBe(404);
    // A new consent must not complete a request admitted under the previous one.
    beforePin = async () => {
      for (const canCreateTasks of [false, true]) {
        await db.workroomAgentGrant.update({ where: { id: grant.id },
          data: { canCreateTasks, ownerCreationVersion: randomUUID() } });
      }
    };
    const stale = [];
    for (const op of ['create', 'epic', 'discover']) {
      stale.push((await call(op, { ...body, requestId: 'old-consent' })).status);
    }
    expect(stale).toEqual([404, 404, 404]);
    beforePin = async () => {};
    expect((await call('create')).status).toBe(200);
    expect((await call('epic')).status).toBe(200);
    expect(await (await call('discover')).json()).toEqual({ ...scope, canCreateTasks: true });
    beforePin = async () => { await db.workroomAgentGrant.update({ where: { id: grant.id }, data: { revokedAt: new Date() } }); };
    expect((await call('create', { ...body, requestId: 'case-2' })).status).toBe(404);
    expect((await call('create')).status).toBe(404);
    const tasks = await db.workroomTask.findMany({ where: { projectId: a.id } });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ creatorGrantId: grant.id, filedAt: expect.any(Date), assigneeGrantId: null,
      state: 'pending', epicId: body.epicId, points: 3 });
  } finally {
    await app.close();
    await db.$transaction([
      db.workroomTask.deleteMany({ where: { project: { ownerId } } }),
      db.workroomEpic.deleteMany({ where: { project: { ownerId } } }),
      db.workroomAgentGrant.deleteMany({ where: { issuer } }),
      db.workroomProject.deleteMany({ where: { ownerId } }),
      db.user.deleteMany({ where: { id: ownerId } }),
    ]).finally(() => db.$disconnect());
  }
}, 20000);
