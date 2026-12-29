import { ThrottlerGuard } from '@nestjs/throttler';
import { Injectable, type ExecutionContext, Controller, Header, HttpCode, Inject, NotFoundException, Post, Req, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { createPublicKey } from 'node:crypto';
import type { Request } from 'express';
import { z } from 'zod';
import { PrismaService } from '../../config/prisma.service';
import { TEAM_CANDIDATES } from '../mcp/team-access.controller';
import type { CandidateLookup } from '../mcp/team-enrollment-preview';
import { createWorkroomMcpReadPort } from './workroom-agent-mcp-read-port';

import { fileItem, filing, filingDigest } from './workroom-agent-filing';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const audience = 'neon-workroom-agent-read';
const assertion = z.strictObject({
  iss: z.string(), aud: z.literal(audience), sub: id, conversationId: z.string().regex(/^\d{17,20}$/),
  iat: z.number().int().positive(), exp: z.number().int().positive(),
  read: z.discriminatedUnion('op', [
    z.strictObject({ op: z.literal('discover') }),
    z.strictObject({ op: z.literal('epic'), projectId: id, grantId: id, key: z.string().trim().min(1).max(100) }),
    z.strictObject({ op: z.literal('list'), projectId: id, grantId: id, limit: z.number().int().min(1).max(50) }),
    z.strictObject({ op: z.literal('get'), projectId: id, grantId: id, taskId: id }),
  ]),
});

const writeAssertion = assertion.omit({ read: true }).extend({
  aud: z.literal('neon-workroom-agent-write'),
  write: z.strictObject({ op: z.literal('create'), projectId: id, grantId: id,
    bodySha256: z.string().regex(/^[0-9a-f]{64}$/) }),
});

function verificationKey(config: ConfigService, write: boolean) {
  const readPem = config.get<string>('WORKROOM_AGENT_READ_VERIFY_KEY')?.trim();
  const writePem = config.get<string>('WORKROOM_AGENT_VERIFY_KEY')?.trim();
  const createPem = config.get<string>('WORKROOM_AGENT_CREATE_VERIFY_KEY')?.trim();
  const pem = write ? createPem : readPem;
  if (!pem?.startsWith('-----BEGIN PUBLIC KEY-----')) throw new NotFoundException();
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048 ||
      [writePem, write ? readPem : createPem].some(other => other && key.equals(createPublicKey(other)))) throw new NotFoundException();
  return pem;
}

function authenticate(request: Request, config: ConfigService): z.infer<typeof assertion>;
function authenticate(request: Request, config: ConfigService, write: true): z.infer<typeof writeAssertion>;
function authenticate(request: Request, config: ConfigService, write = false) {
  const issuer = config.get<string>('WORKROOM_AGENT_ISSUER');
  if (!issuer || !/^\S{1,256}$/.test(issuer)) throw new NotFoundException();
  let pem: string;
  try {
    pem = verificationKey(config, write);
    if (write) verificationKey(config, false);
  } catch { throw new NotFoundException(); }
  const headers = request.rawHeaders.filter((v, i) => i % 2 === 0 && v.toLowerCase() === 'authorization');
  const auth = request.headers.authorization;
  if (headers.length !== 1 || !auth || auth.length > 4096 || !/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(auth))
    throw new UnauthorizedException();
  try {
    const now = Math.floor(Date.now() / 1000);
    const claims = (write ? writeAssertion : assertion).parse(new JwtService({ publicKey: pem }).verify(auth.slice(7), {
      algorithms: ['RS256'], issuer, audience: write ? 'neon-workroom-agent-write' : audience, clockTimestamp: now,
    }));
    if (claims.iat > now + 2 || claims.exp <= claims.iat || claims.exp - claims.iat > 15) throw new Error();
    return claims;
  } catch { throw new UnauthorizedException(); }
}

@Controller('workroom/agent')
export class WorkroomAgentReadsController {
  constructor(private readonly config: ConfigService, private readonly db: PrismaService,
    @Inject(TEAM_CANDIDATES) private readonly lookup: CandidateLookup) {}

  @Post('create')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async create(@Req() request: Request) {
    if (this.config.get('WORKROOM_PROJECTS_ENABLED') !== 'true' ||
        this.config.get('WORKROOM_AGENT_READS_ENABLED') !== 'true' ||
        this.config.get('WORKROOM_AGENT_CREATION_ENABLED') !== 'true') throw new NotFoundException();
    const { iss: issuer, sub: subject, conversationId, exp, write } = authenticate(request, this.config, true);
    const body = filing.safeParse(request.body);
    if (!body.success || filingDigest(body.data) !== write.bodySha256) throw new UnauthorizedException();
    try {
      return await fileItem(this.db, this.lookup, { issuer, subject, conversationId, exp,
        projectId: write.projectId, grantId: write.grantId }, body.data);
    } catch { throw new NotFoundException(); }
  }

  @Post('read')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async read(@Req() request: Request) {
    if (this.config.get('WORKROOM_PROJECTS_ENABLED') !== 'true' ||
        this.config.get('WORKROOM_AGENT_READS_ENABLED') !== 'true') throw new NotFoundException();
    const { iss: issuer, sub: subject, conversationId, read, exp } = authenticate(request, this.config);
    const current = () => this.db.workroomAgentGrant.findFirst({
      where: { issuer, subject, discordConversationId: conversationId, canReadTasks: true,
        revokedAt: null, expiresAt: { gt: new Date() }, project: { owner: { isDemo: false } } },
      select: { id: true, projectId: true, canCreateTasks: true, ownerCreationVersion: true, ownerReadMemberId: true,
        ownerReadConversationId: true, ownerReadEnrollmentVersion: true, project: { select: { ownerId: true } } },
    });
    try {
      const grant = await current();
      if (!grant || (read.op !== 'discover' && (read.projectId !== grant.projectId || read.grantId !== grant.id)))
        throw new NotFoundException();
      const { ownerId } = grant.project;
      const members = () => this.db.goalMcpMember.findMany({
        where: { issuer, subject, revokedAt: null, team: { ownerId } }, take: 2,
        select: { id: true, teamId: true, enrollmentVersion: true },
      });
      const before = await members();
      if (before.length !== 1) throw new NotFoundException();
      const member = before[0];
      const binding = { issuer, subject, projectId: grant.projectId, discordConversationId: conversationId };
      const port = createWorkroomMcpReadPort(this.db);
      const canFile = (g: typeof grant) => {
        if (!g.canCreateTasks || g.ownerReadMemberId !== member.id || g.ownerReadConversationId !== conversationId ||
            g.ownerReadEnrollmentVersion !== member.enrollmentVersion ||
            this.config.get('WORKROOM_AGENT_CREATION_ENABLED') !== 'true') return false;
        try { return !!verificationKey(this.config, true); } catch { return false; }
      };
      const allowed = canFile(grant);
      if (read.op === 'epic' && !allowed) throw new NotFoundException();
      const result = read.op === 'discover' ? { projectId: grant.projectId, grantId: grant.id,
          ...(allowed ? { canCreateTasks: true } : {}) }
        : read.op === 'epic' ? { epic: await this.db.workroomEpic.findUniqueOrThrow({
            where: { projectId_key: { projectId: grant.projectId, key: read.key } },
            select: { id: true, projectId: true, key: true, title: true },
          }) }
        : read.op === 'list' ? await port.list(binding, { limit: read.limit })
        : await port.get(binding, { taskId: read.taskId });
      // Nothing leaves the Service until both authorities have been rechecked.
      const pins = await this.lookup(ownerId, member.teamId);
      const pin = pins.find(p => p.ownerId === ownerId && p.teamId === member.teamId &&
        p.issuer === issuer && p.subject === subject && p.conversationId === conversationId);
      const [fresh, after] = await Promise.all([current(), members()]);
      if (!result || !pin || pin.validUntil.getTime() <= Date.now() || exp * 1000 <= Date.now() ||
          fresh?.id !== grant.id || fresh.projectId !== grant.projectId || fresh.project.ownerId !== ownerId ||
          (allowed && !canFile(fresh)) ||
          (allowed && (read.op === 'discover' || read.op === 'epic') && fresh.ownerCreationVersion !== grant.ownerCreationVersion) ||
          after.length !== 1 || after[0].id !== member.id || after[0].enrollmentVersion !== member.enrollmentVersion)
        throw new NotFoundException();
      return result;
    } catch { throw new NotFoundException(); }
  }
}


// The ordinary IP tracker still applies to every other endpoint and to failed
// authentication. Never trust an unverified JWT field or a client-provided ID.
// Access checks remain independent in the controller.
@Injectable()
export class WorkroomThrottleGuard extends ThrottlerGuard {
  @Inject(ConfigService) private readonly config: ConfigService;

  protected override generateKey(context: ExecutionContext, tracker: string, name: string): string {
    if (context.getClass() === WorkroomAgentReadsController &&
        context.getHandler() === WorkroomAgentReadsController.prototype.read &&
        this.config.get('WORKROOM_PROJECTS_ENABLED') === 'true' &&
        this.config.get('WORKROOM_AGENT_READS_ENABLED') === 'true') {
      try {
        const { iss, sub } = authenticate(context.switchToHttp().getRequest<Request>(), this.config);
        tracker = JSON.stringify(['workroom-read', iss, sub]);
      } catch {
        // The controller rejects invalid credentials after the IP limit is applied.
      }
    }
    return super.generateKey(context, tracker, name);
  }
}
