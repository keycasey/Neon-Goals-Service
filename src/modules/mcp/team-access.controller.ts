import { Body, NotFoundException, Post, Controller, Get, Header, Inject, Optional, UnauthorizedException, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PrismaService } from '../../config/prisma.service';
import { mcpFeatureEnabled } from './mcp-oauth.service';

import { previewTeamEnrollment, type CandidateLookup } from './team-enrollment-preview';

import { EnrollmentReviews } from './team-enrollment-reviews';

export const TEAM_CANDIDATES = Symbol('TEAM_CANDIDATES');

@Controller('team-access')
@UseGuards(JwtAuthGuard)
export class TeamAccessController {
  constructor(
    private readonly db: PrismaService,
    private readonly config: ConfigService,
    @Optional() @Inject(TEAM_CANDIDATES) private readonly lookup?: CandidateLookup,
    @Optional() @Inject(EnrollmentReviews) private readonly reviews?: EnrollmentReviews,
  ) {}

  @Get('members')
  @Header('Cache-Control', 'private, no-store')
  async members(@CurrentUser('userId') ownerId: string) {
    if (!ownerId) throw new UnauthorizedException();
    if (!this.reviews) throw new NotFoundException();
    return this.reviews.members(this.db, ownerId);
  }

  @Post('revoke')
  @Header('Cache-Control', 'private, no-store')
  async revoke(@CurrentUser('userId') ownerId: string, @Body() body: unknown) {
    if (!ownerId) throw new UnauthorizedException();
    if (!this.reviews) throw new NotFoundException();
    return this.reviews.revoke(this.db, ownerId, body);
  }

  @Post('enroll')
  @Header('Cache-Control', 'private, no-store')
  async enroll(@CurrentUser('userId') ownerId: string, @Body() body: unknown) {
    if (!ownerId) throw new UnauthorizedException();
    if (!this.reviews || !this.lookup) throw new NotFoundException();
    return this.reviews.confirm(this.db, this.lookup, ownerId, body);
  }

  @Get('preview')
  @Header('Cache-Control', 'private, no-store')
  async preview(@CurrentUser('userId') ownerId: string) {
    if (!ownerId) throw new UnauthorizedException();
    const teams = await this.db.goalMcpTeam.findMany({
      where: { ownerId }, select: { id: true }, orderBy: { id: 'asc' },
    });
    const lookup = this.lookup;
    const reviews = this.reviews;
    const review = reviews && lookup && await this.db.user.findFirst({
      where: { id: ownerId, isDemo: false }, select: { id: true },
    }) ? reviews.open : undefined;
    return Promise.all(teams.map(async ({ id }) => ({
      teamId: id,
      ...(lookup ? await previewTeamEnrollment(this.db, lookup, ownerId, id, review)
        : { status: 'unavailable' as const }),
    })));
  }

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async summary(@CurrentUser('userId') ownerId: string) {
    if (!ownerId) throw new UnauthorizedException();
    const now = new Date();
    const teams = await this.db.goalMcpTeam.findMany({
      where: { ownerId },
      select: {
        _count: { select: { goals: { where: { userId: ownerId } } } },
        members: {
          where: { revokedAt: null },
          select: {
            role: true, enrollmentVersion: true,
            grants: {
              where: { revokedAt: null, expiresAt: { gt: now } },
              select: { membershipVersion: true, scopes: true },
            },
          },
        },
      },
    });
    const members = teams.flatMap(team => team.members);
    const withScope = (scope: string) => members.filter(member =>
      member.grants.some(grant => grant.membershipVersion === member.enrollmentVersion
        && grant.scopes.includes(scope))).length;
    return {
      ...(this.reviews ? { membershipManagement: true } : {}),
      teamCount: teams.length,
      memberships: members.length,
      orchestrators: members.filter(member => member.role === 'orchestrator').length,
      withReadGrant: withScope('goals:read'),
      withWriteGrant: withScope('goals:write'),
      sharedGoals: teams.reduce((sum, team) => sum + team._count.goals, 0),
      teamToolsEnabled: mcpFeatureEnabled(this.config, 'MCP_ENABLED')
        && this.config.get('MCP_TEAM_GRANTS_ENABLED') === 'true',
    };
  }
}
