import 'reflect-metadata';
import { expect, test, mock } from 'bun:test';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Module } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { PrismaService } from '../../config/prisma.service';
import { WorkroomProjectsController } from './workroom-projects.controller';

test('HTTP project reads require a valid JWT and use its identity', async () => {
  const secret = randomUUID();
  const config = new ConfigService({ JWT_SECRET: secret, WORKROOM_PROJECTS_ENABLED: 'true' });
  const findMany = mock(async (_query: unknown) => []);
  const strategy = new JwtStrategy(config, {
    validateUser: async (id: string) => ({ id, name: 'Fixture', email: 'fixture@example.invalid' }),
  } as never);
  @Module({
    controllers: [WorkroomProjectsController],
    providers: [
      { provide: JwtStrategy, useValue: strategy },
      { provide: ConfigService, useValue: config },
      { provide: PrismaService, useValue: { workroomProject: { findMany } } },
    ],
  })
  class TestModule {}
  const app = await NestFactory.create(TestModule, { logger: false, abortOnError: false });
  try {
    app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1');
    const url = (await app.getUrl()) + '/api/workroom/projects?ownerId=unrelated';
    const jwt = new JwtService({ secret });
    const request = (token?: string) => fetch(url, {
      headers: token ? { Authorization: 'Bearer ' + token } : {},
    });
    for (const token of [undefined, jwt.sign({ sub: 'owner' }, { expiresIn: -1 })]) {
      const denied = await request(token);
      expect(denied.status).toBe(401);
      await denied.text();
    }
    expect(findMany).not.toHaveBeenCalled();
    const allowed = await request(jwt.sign({ sub: 'owner' }, { expiresIn: 60 }));
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('cache-control')).toBe('private, no-store');
    expect(await allowed.json()).toEqual([]);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { ownerId: 'owner', owner: { isDemo: false } },
    }));
  } finally {
    await app.close();
  }
});
