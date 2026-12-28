import {
  BadRequestException, Body, ConflictException, Controller, Delete, Header, HttpCode,
  NotFoundException, Param, Post, UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PrismaService } from '../../config/prisma.service';

const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const grantInput = z.strictObject({
  subject: identifier,
  ttlMinutes: z.number().int().min(1).max(1440),
});

@Controller('workroom/projects/:projectId/agent-grants')
@UseGuards(JwtAuthGuard)
export class WorkroomAgentGrantsController {
  constructor(private readonly config: ConfigService, private readonly prisma: PrismaService) {}

  private requireEnabled(ownerId: string) {
    if (!ownerId || this.config.get('WORKROOM_PROJECTS_ENABLED') !== 'true'
      || this.config.get('WORKROOM_GRANT_ADMIN_ENABLED') !== 'true') throw new NotFoundException();
  }

  @Post()
  @Header('Cache-Control', 'private, no-store')
  async create(
    @CurrentUser('userId') ownerId: string,
    @Param('projectId') projectId: string,
    @Body() body: unknown,
  ) {
    this.requireEnabled(ownerId);
    const issuer = this.config.get<string>('WORKROOM_AGENT_ISSUER');
    if (!issuer || issuer.length > 256 || /\s/.test(issuer)) throw new NotFoundException();

    const input = grantInput.safeParse(body);
    if (!input.success || !identifier.safeParse(projectId).success) throw new BadRequestException('Invalid Workroom grant');
    const { subject, ttlMinutes } = input.data;
    try {
      return await this.prisma.$transaction(async tx => {
        const rows = await tx.$queryRaw<{ id: string }[]>`
          SELECT p.id FROM "WorkroomProject" p JOIN "User" u ON u.id=p."ownerId" AND NOT u."isDemo"
          WHERE p.id=${projectId} AND u.id=${ownerId} FOR UPDATE OF p`;
        if (rows.length !== 1) throw new NotFoundException();
        if (await tx.workroomAgentGrant.findFirst({
          where: { projectId, issuer, subject }, select: { id: true },
        })) throw new ConflictException('A grant record already exists');
        return tx.workroomAgentGrant.create({
          data: {
            issuer, subject, canUpdateTasks: true,
            expiresAt: new Date(Date.now() + ttlMinutes * 60_000),
            project: { connect: { id: projectId, ownerId, owner: { isDemo: false } } },
          },
          select: { id: true, expiresAt: true },
        });
      }, { isolationLevel: 'ReadCommitted' });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError)) throw error;
      if (error.code === 'P2025' || error.code === 'P2018') throw new NotFoundException();
      if (error.code === 'P2002') throw new ConflictException('A grant record already exists');
      throw error;
    }
  }

  @Delete(':grantId')
  @Header('Cache-Control', 'private, no-store')
  @HttpCode(204)
  async revoke(
    @CurrentUser('userId') ownerId: string,
    @Param('projectId') projectId: string,
    @Param('grantId') grantId: string,
  ) {
    this.requireEnabled(ownerId);
    if (!identifier.safeParse(projectId).success || !identifier.safeParse(grantId).success) throw new NotFoundException();
    const where = { id: grantId, projectId, project: { ownerId, owner: { isDemo: false } } };
    const revoked = await this.prisma.workroomAgentGrant.updateMany({
      where: { ...where, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (revoked.count === 0 && !await this.prisma.workroomAgentGrant.findFirst({ where, select: { id: true } })) {
      throw new NotFoundException();
    }
  }
}
