import { Body, Controller, Header, NotFoundException, Post, Req, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { z } from 'zod/v4';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { WorkroomOwnerPairingRuntime } from './workroom-owner-pairing.runtime';

const begin = z.strictObject({ action:z.literal('begin_owner_pairing') });
const complete = z.strictObject({ action:z.literal('complete_owner_pairing'), transactionId:z.string().uuid() });
type GatedRequest = Request & { user?: { userId?: string } };

@Controller('team-access/projects/pilot/pairing')
@UseGuards(JwtAuthGuard)
export class WorkroomOwnerPairingController {
  private readonly jwt = new JwtService();

  constructor(private readonly runtime: WorkroomOwnerPairingRuntime, private readonly config: ConfigService) {}

  private proof(request: GatedRequest) {
    const ownerRef = request.user?.userId;
    const token = /^Bearer ([A-Za-z0-9_.-]+)$/i.exec(request.headers.authorization ?? '')?.[1];
    const secret = this.config.get<string>('JWT_SECRET');
    if (!ownerRef || !token || !secret || token.length > 8192) throw new NotFoundException();
    const assertCurrent = () => {
      if (!this.runtime.isPairingActive()) throw new NotFoundException();
      try {
        const claims = this.jwt.verify<{ sub:string; exp?:number }>(token, { secret, algorithms:['HS256'] });
        if (claims.sub !== ownerRef || !Number.isFinite(claims.exp)) throw new Error();
      } catch { throw new NotFoundException(); }
    };
    assertCurrent();
    const sessionBinding = createHash('sha256').update('neon-workroom-pairing-browser-v1\0').update(token).digest('hex');
    return Object.freeze({ ownerRef, sessionBinding, assertCurrent });
  }

  @Post('begin')
  @Header('Cache-Control','private, no-store')
  async begin(@Req() request: GatedRequest, @Body() body: unknown) {
    if (!begin.safeParse(body).success) throw new NotFoundException();
    const result = await this.runtime.beginBrowser(this.proof(request));
    if (!result) throw new NotFoundException();
    return result;
  }

  @Post('complete')
  @Header('Cache-Control','private, no-store')
  async complete(@Req() request: GatedRequest, @Body() body: unknown) {
    const input = complete.safeParse(body);
    if (!input.success) throw new NotFoundException();
    const result = await this.runtime.completeBrowser(input.data.transactionId, this.proof(request));
    if (!result) throw new NotFoundException();
    return result;
  }
}
