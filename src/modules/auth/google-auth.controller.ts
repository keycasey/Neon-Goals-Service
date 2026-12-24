import { ConflictException, Controller, Get, Req, Res, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import type { Request, Response } from 'express';
import { CodeChallengeMethod, OAuth2Client } from 'google-auth-library';
import { randomBytes } from 'node:crypto';
import { DEFAULT_AI_MODEL_ID } from '../../config/ai-models';
import { PrismaService } from '../../config/prisma.service';
import { AuthService } from './auth.service';

class ExistingEmailAccount extends ConflictException {}

const cookieName = 'neon_google_oauth';

@Controller('auth/google')
export class GoogleAuthController {
  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
  ) {}

  private options() {
    const clientId = this.config.get<string>('GOOGLE_CLIENT_ID');
    const secret = this.config.get<string>('GOOGLE_CLIENT_SECRET');
    const redirect = this.config.get<string>('GOOGLE_CALLBACK_URL');
    const frontend = this.config.get<string>('FRONTEND_URL');
    if (!clientId || !secret || !redirect || !frontend) {
      throw new ServiceUnavailableException('Google sign-in is not configured');
    }
    return {
      clientId,
      client: new OAuth2Client(clientId, secret, redirect),
      destination: new URL('/auth/callback', frontend),
      cookie: { httpOnly: true, secure: new URL(redirect).protocol === 'https:', sameSite: 'lax' as const, path: new URL(redirect).pathname },
    };
  }

  @Get()
  async start(@Res() res: Response) {
    const { client, cookie } = this.options();
    const state = randomBytes(32).toString('base64url');
    const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync();
    res.setHeader('Cache-Control', 'no-store');
    res.cookie(cookieName, state + '.' + codeVerifier, { ...cookie, maxAge: 10 * 60 * 1000 });
    return res.redirect(303, client.generateAuthUrl({
      state, scope: ['openid', 'email', 'profile'], code_challenge: codeChallenge,
      code_challenge_method: CodeChallengeMethod.S256,
    }));
  }

  @Get('callback')
  async callback(@Req() req: Request, @Res() res: Response) {
    const { client, clientId, cookie, destination } = this.options();
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.clearCookie(cookieName, cookie);
    try {
      const match = req.headers.cookie?.match(/(?:^|;\s*)neon_google_oauth=([\w-]{43})\.([\w.~-]{43,128})(?:;|$)/);
      const { code, state } = req.query;
      if (!match || state !== match[1] || typeof code !== 'string' || !code) {
        throw new UnauthorizedException();
      }
      const { tokens } = await client.getToken({ code, codeVerifier: match[2] });
      if (!tokens.id_token) throw new UnauthorizedException();
      const claims = (await client.verifyIdToken({ idToken: tokens.id_token, audience: clientId })).getPayload();
      if (!claims?.sub || !claims.email || claims.email_verified !== true) throw new UnauthorizedException();
      const { access_token } = await this.auth.generateToken(await this.findOrCreate(claims.sub, claims.email, claims.name));
      destination.hash = new URLSearchParams({ token: access_token }).toString();
    } catch (error) {
      const collision = error instanceof ConflictException ||
        (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002');
      destination.searchParams.set('error', error instanceof ExistingEmailAccount
        ? 'google_existing_email'
        : collision
          ? 'google_existing_account'
          : 'Google sign-in could not be completed. Please try again.');
    }
    return res.redirect(303, destination.toString());
  }

  private async findOrCreate(googleId: string, address: string, displayName?: string) {
    const existing = await this.prisma.user.findUnique({ where: { googleId } });
    if (existing) return existing;

    const email = address.toLowerCase();
    const matching = await this.prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } });
    if (matching?.passwordHash) throw new ExistingEmailAccount();
    if (matching) throw new ConflictException();
    const name = displayName?.trim() || email.split('@')[0];
    return this.prisma.user.create({
      data: {
        googleId, email, name, emailVerified: new Date(),
        settings: { create: { displayName: name, chatModel: DEFAULT_AI_MODEL_ID } },
      },
    });
  }
}
