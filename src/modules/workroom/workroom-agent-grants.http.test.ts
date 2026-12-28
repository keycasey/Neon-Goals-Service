import 'reflect-metadata';
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../../config/prisma.service';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { WorkroomAgentGrantsController } from './workroom-agent-grants.controller';
import { advanceWorkroomTask } from './workroom-agent-tasks';

const databaseUrl = process.env.WORKROOM_TEST_DATABASE_URL;
test.skipIf(!databaseUrl)('grant administration uses the JWT owner and revocation denies the next task write', async () => {
  const db = new PrismaClient({ datasourceUrl: databaseUrl });
  const ids = Array.from({ length: 3 }, () => randomUUID());
  const issuer = 'fixture-issuer';
  const subject = 'fixture-conversation';
  const secret = randomUUID();
  const config = new ConfigService({
    JWT_SECRET: secret, WORKROOM_PROJECTS_ENABLED: 'true', WORKROOM_GRANT_ADMIN_ENABLED: 'true', WORKROOM_AGENT_ISSUER: issuer,
  });
  const strategy = new JwtStrategy(config, {
    validateUser: (id: string) => db.user.findUniqueOrThrow({ where: { id } }),
  } as never);
  @Module({
    controllers: [WorkroomAgentGrantsController],
    providers: [
      { provide: PrismaService, useValue: db },
      { provide: ConfigService, useValue: config },
      { provide: JwtStrategy, useValue: strategy },
    ],
  })
  class FixtureModule {}
  const app = await NestFactory.create(FixtureModule, { logger: false, abortOnError: false });
  try {
    await db.user.createMany({ data: ids.map((id, i) => ({
      id, name: 'Fixture', email: id + '@example.invalid', isDemo: i === 2,
    })) });
    const projectFor = (ownerId: string) => db.workroomProject.create({
      data: { ownerId, title: 'Fixture', outcome: 'Verify scope', tasks: { create: { title: 'Task', acceptance: 'Advance' } } },
      include: { tasks: true },
    });
    const ownerProject = await projectFor(ids[0]);
    const demoProject = await projectFor(ids[2]);
    await app.listen(0, '127.0.0.1');
    const base = await app.getUrl();
    const jwt = new JwtService({ secret });
    const request = async (projectId: string, ownerId?: string, grantId?: string, body: unknown = { subject, ttlMinutes: 10 }) => {
      const response = await fetch(base + '/workroom/projects/' + projectId + '/agent-grants' + (grantId ? '/' + grantId : ''), {
        method: grantId ? 'DELETE' : 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(ownerId ? { Authorization: 'Bearer ' + jwt.sign({ sub: ownerId }, { expiresIn: 60 }) } : {}),
        },
        ...(grantId ? {} : { body: JSON.stringify(body) }),
      });
      const data = await response.text();
      return { status: response.status, cache: response.headers.get('cache-control'), data: data ? JSON.parse(data) : undefined };
    };
    expect((await request(ownerProject.id)).status).toBe(401);
    expect((await request(ownerProject.id, ids[1])).status).toBe(404);
    expect((await request(demoProject.id, ids[2])).status).toBe(404);
    expect((await request(ownerProject.id, ids[0], undefined, { subject, ttlMinutes: 10, issuer: 'spoof' })).status).toBe(400);
    const created = await request(ownerProject.id, ids[0]);
    expect(created.status).toBe(201);
    expect(created.cache).toBe('private, no-store');
    expect(Object.keys(created.data).sort()).toEqual(['expiresAt', 'id']);
    expect((await request(ownerProject.id, ids[1])).status).toBe(404);
    expect((await request(ownerProject.id, ids[1], created.data.id)).status).toBe(404);
    expect((await request(demoProject.id, ids[0], created.data.id)).status).toBe(404);
    expect((await request(ownerProject.id, ids[0], created.data.id)).status).toBe(204);
    expect((await request(ownerProject.id, ids[0], created.data.id)).status).toBe(204);
    expect((await request(ownerProject.id, ids[0])).status).toBe(409);
    expect(await advanceWorkroomTask(db, { issuer, subject }, ownerProject.id, ownerProject.tasks[0].id)).toBe(false);
  } finally {
    try {
      await app.close();
      await db.$transaction([
        db.workroomAgentGrant.deleteMany({ where: { project: { ownerId: { in: ids } } } }),
        db.workroomTask.deleteMany({ where: { project: { ownerId: { in: ids } } } }),
        db.workroomProject.deleteMany({ where: { ownerId: { in: ids } } }),
        db.user.deleteMany({ where: { id: { in: ids } } }),
      ]);
    } finally {
      await db.$disconnect();
    }
  }
}, 15000);
