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

  @Post('start')
  @Header('Cache-Control','private, no-store')
  async start(@Req() request: GatedRequest, @Body() body: unknown) {
    if (!z.strictObject({ action:z.literal('start_owner_pairing') }).safeParse(body).success) throw new NotFoundException();
    const result = await this.runtime.startOwner(this.proof(request));
    if (!result) throw new NotFoundException();
    return result;
  }

  @Post('begin')
  @Header('Cache-Control','private, no-store')
  async begin(@Req() request: GatedRequest, @Body() body: unknown) {
    if (!begin.safeParse(body).success) throw new NotFoundException();
    const result = await this.runtime.beginBrowser(this.proof(request));
    if (!result) throw new NotFoundException();
    return result;
  }

  @Post('confirmation')
  @Header('Cache-Control','private, no-store')
  async confirmation(@Req() request: GatedRequest, @Body() body: unknown) {
    const input = z.strictObject({ transactionId:z.string().uuid() }).safeParse(body);
    if (!input.success) throw new NotFoundException();
    const result = await this.runtime.browserConfirmation(input.data.transactionId, this.proof(request));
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

  @Post('settings')
  @Header('Cache-Control','private, no-store')
  async settings(@Req() request: GatedRequest, @Body() body: unknown) {
    const nonce = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
    const transactionId = z.string().uuid();
    const input = z.discriminatedUnion('action', [
      z.strictObject({ action:z.literal('start'), tabKey:nonce, transactionId }),
      z.strictObject({ action:z.literal('exchange'), tabKey:nonce, state:nonce, code:z.string().regex(/^[A-Za-z0-9._~-]{1,512}$/) }),
      z.strictObject({ action:z.literal('confirm'), transactionId, confirmation:nonce }),
    ]).safeParse(body);
    if (!input.success) throw new NotFoundException();
    const data = input.data;
    const proof = { ...this.proof(request), ...('tabKey' in data ? {tabKey:data.tabKey} : {}) };
    const result = data.action === 'start' ? await this.runtime.startSettings(data.transactionId,proof)
      : data.action === 'exchange' ? await this.runtime.exchangeSettings(data.state,data.code,proof)
      : await this.runtime.confirmSettings(data.transactionId,data.confirmation,proof);
    if (!result) throw new NotFoundException();
    return result;
  }
}
