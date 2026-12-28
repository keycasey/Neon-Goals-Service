import { Controller, Header, HttpCode, NotFoundException, Param, Post, Req, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { createPublicKey } from 'node:crypto';
import type { Request } from 'express';
import { z } from 'zod';
import { PrismaService } from '../../config/prisma.service';
import { advanceWorkroomTask } from './workroom-agent-tasks';

const audience = 'neon-workroom-agent-write';
const identifier = z.string().min(1).max(160).regex(/^[A-Za-z0-9_-]+$/).refine(value => value === value.trim());
const assertion = z.strictObject({
  iss: z.string(), aud: z.literal(audience), sub: identifier,
  iat: z.number().int().positive(), exp: z.number().int().positive(),
  op: z.literal('workroom:task:advance'), projectId: identifier, taskId: identifier,
});

@Controller('workroom/agent/projects/:projectId/tasks/:taskId')
export class WorkroomAgentTaskWritesController {
  constructor(private readonly config: ConfigService, private readonly prisma: PrismaService) {}

  @Post('advance')
  @HttpCode(204)
  @Header('Cache-Control', 'private, no-store')
  async advance(@Req() request: Request, @Param('projectId') projectId: string, @Param('taskId') taskId: string) {
    if (this.config.get('WORKROOM_PROJECTS_ENABLED') !== 'true'
      || this.config.get('WORKROOM_AGENT_WRITES_ENABLED') !== 'true') throw new NotFoundException();

    const issuer = this.config.get<string>('WORKROOM_AGENT_ISSUER');
    const pem = this.config.get<string>('WORKROOM_AGENT_VERIFY_KEY')?.trim();
    if (!issuer || issuer.length > 256 || /\s/.test(issuer) || !pem?.startsWith('-----BEGIN PUBLIC KEY-----')) {
      throw new NotFoundException();
    }
    let modulus = 0;
    try {
      const key = createPublicKey(pem);
      if (key.asymmetricKeyType === 'rsa') modulus = key.asymmetricKeyDetails?.modulusLength ?? 0;
    } catch {
      throw new NotFoundException();
    }
    if (modulus < 2048) throw new NotFoundException();

    const headers = request.rawHeaders.filter((header, index) => index % 2 === 0 && header.toLowerCase() === 'authorization');
    const auth = request.headers.authorization;
    if (headers.length !== 1 || !auth || auth.length > 4096
      || !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(auth) || auth !== auth.trim()) {
      throw new UnauthorizedException();
    }

    const now = Math.floor(Date.now() / 1000);
    let decoded: unknown;
    try {
      // Deliberately not the personal JWT service or its signing secret.
      const verifier = new JwtService({ publicKey: pem });
      decoded = verifier.verify(auth.slice(7), { algorithms: ['RS256'], issuer, audience, clockTimestamp: now });
    } catch {
      throw new UnauthorizedException();
    }
    const parsed = assertion.safeParse(decoded);
    if (!parsed.success || parsed.data.iat > now + 3 || parsed.data.exp <= parsed.data.iat
      || parsed.data.exp - parsed.data.iat > 60) throw new UnauthorizedException();

    const { sub, projectId: assertedProject, taskId: assertedTask } = parsed.data;
    if (assertedProject !== projectId || assertedTask !== taskId
      || !await advanceWorkroomTask(this.prisma, { issuer, subject: sub }, projectId, taskId)) {
      throw new NotFoundException();
    }
  }
}
