import 'reflect-metadata';
import { expect, test } from 'bun:test';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../../config/prisma.service';
import { WorkroomAgentTaskWritesController } from './workroom-agent-task-writes.controller';

const databaseUrl = process.env.WORKROOM_TEST_DATABASE_URL;
test.skipIf(!databaseUrl)('agent write requires a task-bound host assertion and an active project grant', async () => {
  const db = new PrismaClient({ datasourceUrl: databaseUrl });
  const email = randomUUID() + '@example.invalid';
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const issuer = 'https://gateway.example.invalid/admitted-workroom';
  let enabled = false;
  const config = { get: (key: string) => ({
    WORKROOM_PROJECTS_ENABLED: 'true', WORKROOM_AGENT_WRITES_ENABLED: String(enabled),
    WORKROOM_AGENT_ISSUER: issuer, WORKROOM_AGENT_VERIFY_KEY: publicKey,
  }[key]) };
  @Module({
    controllers: [WorkroomAgentTaskWritesController],
    providers: [{ provide: ConfigService, useValue: config }, { provide: PrismaService, useValue: db }],
  })
  class FixtureModule {}
  const app = await NestFactory.create(FixtureModule, { logger: false, abortOnError: false });
  try {
    const user = await db.user.create({ data: { email, name: 'Fixture' } });
    const makeProject = () => db.workroomProject.create({ data: {
      ownerId: user.id, title: 'Fixture', outcome: 'Test host assertion',
      tasks: { create: [{ title: 'Advance', acceptance: 'Authorized' }, { title: 'Keep', acceptance: 'Denied' }] },
    }, include: { tasks: true } });
    const a = await makeProject();
    const b = await makeProject();
    const subject = 'admitted-fixture-conversation';
    const grant = await db.workroomAgentGrant.create({
      data: { projectId: a.id, subject, issuer, canUpdateTasks: true, expiresAt: new Date(Date.now() + 60_000) },
    });
    await app.listen(0, '127.0.0.1');
    const base = await app.getUrl();
    const call = async (projectId: string, taskId: string, token?: string) => {
      const r = await fetch(base + '/workroom/agent/projects/' + projectId + '/tasks/' + taskId + '/advance', {
        method: 'POST', headers: token ? { Authorization: 'Bearer ' + token } : {},
      });
      await r.text();
      return { status: r.status, cache: r.headers.get('cache-control') };
    };
    const jwt = new JwtService({ privateKey });
    const target = a.tasks[0].id;
    const sign = (claims: Record<string, unknown> = {}) => {
      const now = Math.floor(Date.now() / 1000);
      return jwt.sign({
        iss: issuer, aud: 'neon-workroom-agent-write', sub: subject, iat: now, exp: now + 30,
        op: 'workroom:task:advance', projectId: a.id, taskId: target, ...claims,
      }, { algorithm: 'RS256' });
    };
    expect((await call(a.id, target, sign())).status).toBe(404);
    enabled = true;
    expect((await call(a.id, target)).status).toBe(401);
    const personal = new JwtService({ secret: randomUUID() }).sign({ sub: user.id, role: 'agent' });
    expect((await call(a.id, target, personal)).status).toBe(401);
    expect((await call(a.id, target, 'ag_fixture_opaque_credential')).status).toBe(401);
    for (const claims of [
      { aud: 'personal' }, { iss: 'another-issuer' }, { exp: Math.floor(Date.now() / 1000) + 600 },
      { exp: Math.floor(Date.now() / 1000) - 5 }, { iat: Math.floor(Date.now() / 1000) + 20 },
      { op: 'close-issue' }, { ownerId: user.id },
    ]) expect((await call(a.id, target, sign(claims))).status).toBe(401);
    expect((await call(a.id, a.tasks[1].id, sign())).status).toBe(404);
    expect((await call(b.id, b.tasks[0].id, sign({ projectId: b.id, taskId: b.tasks[0].id }))).status).toBe(404);
    expect((await call(a.id, target, sign({ sub: 'different-conversation' }))).status).toBe(404);
    const valid = sign();
    expect(await call(a.id, target, valid)).toEqual({ status: 204, cache: 'private, no-store' });
    expect((await call(a.id, target, valid)).status).toBe(404);
    await db.workroomAgentGrant.update({ where: { id: grant.id }, data: { revokedAt: new Date() } });
    expect((await call(a.id, a.tasks[1].id, sign({ taskId: a.tasks[1].id }))).status).toBe(404);
    const changed = await db.workroomTask.findMany({ where: { projectId: { in: [a.id, b.id] }, state: 'in_progress' } });
    expect(changed.map(task => task.id)).toEqual([target]);
  } finally {
    try {
      await app.close();
      await db.$transaction([
        db.workroomAgentGrant.deleteMany({ where: { project: { owner: { email } } } }),
        db.workroomTask.deleteMany({ where: { project: { owner: { email } } } }),
        db.workroomProject.deleteMany({ where: { owner: { email } } }),
        db.user.deleteMany({ where: { email } }),
      ]);
    } finally {
      await db.$disconnect();
    }
  }
}, 15000);
