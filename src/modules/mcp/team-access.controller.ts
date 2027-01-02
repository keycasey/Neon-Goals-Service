import { childDisplaySnapshot, displayProfiles } from './discord-display';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { z } from 'zod';
import { Body, NotFoundException, Post, Controller, Get, Header, Inject, Optional, UnauthorizedException, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PrismaService } from '../../config/prisma.service';
import { mcpFeatureEnabled } from './mcp-oauth.service';

import { previewTeamEnrollment, type CandidateLookup } from './team-enrollment-preview';

import { TeamConnectorReviews, TEAM_CONNECTOR_HOST, type TeamConnectorHost } from './team-connector-reviews';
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
    @Optional() @Inject(TEAM_CONNECTOR_HOST) private readonly host?: TeamConnectorHost,
  ) {}

  private readonly connections = new TeamConnectorReviews();

  private connector(ownerId: string) {
    if (!ownerId) throw new UnauthorizedException();
    if (!this.lookup || !this.host || !mcpFeatureEnabled(this.config, 'MCP_ENABLED') ||
        this.config.get('MCP_TEAM_GRANTS_ENABLED') !== 'true' ||
        this.config.get('MCP_TEAM_CONNECTOR_ENABLED') !== 'true' ||
        this.config.get('WORKROOM_OWNER_PAIRING_ENABLED') === 'true' ||
        this.config.get('WORKROOM_OWNER_PILOT_SETUP_ENABLED') === 'true' ||
        !this.host.available()) throw new NotFoundException();
    return this.host;
  }

  @Post('connector/team')
  @Header('Cache-Control', 'private, no-store')
  async prepareConnectorTeam(@CurrentUser('userId') ownerId: string, @Body() body: unknown) {
    const host = this.connector(ownerId);
    if (!z.strictObject({ action: z.literal('prepare_team') }).safeParse(body).success) {
      throw new BadRequestException('Explicit team setup required');
    }
    return this.db.$transaction(async tx => {
      // Serialize with other setup requests, including the separate pilot path.
      const rows = await tx.$queryRaw<{ githubId: string | null }[]>`
        SELECT "githubId" FROM "User" WHERE id=${ownerId} AND NOT "isDemo" FOR UPDATE`;
      const githubId = rows[0]?.githubId;
      const verify = () => {
        if (!githubId || this.connector(ownerId) !== host ||
            host.matchesOwner?.(ownerId, githubId) !== true) throw new NotFoundException();
      };
      verify();
      const teams = await tx.goalMcpTeam.findMany({ where: { ownerId }, take: 2, select: { id: true } });
      if (teams.length > 1) throw new ConflictException('Team selection is ambiguous');
      const team = teams[0] ?? await tx.goalMcpTeam.create({ data: { ownerId }, select: { id: true } });
      verify();
      return { teamId: team.id };
    }, { isolationLevel: 'ReadCommitted' });
  }

  private async verifiedHost(ownerId: string) {
    const host = this.connector(ownerId);
    const row = await this.db.user.findFirst({
      where: { id: ownerId, isDemo: false }, select: { githubId: true },
    });
    if (!row?.githubId || host.matchesOwner?.(ownerId, row.githubId) !== true) throw new NotFoundException();
    return host;
  }

  @Post('connector/preview')
  @Header('Cache-Control', 'private, no-store')
  async connectionPreview(@CurrentUser('userId') ownerId: string) {
    const host = await this.verifiedHost(ownerId);
    const reserved = host.reservedGrantId?.(ownerId);
    const rows = await this.connections.preview(this.db, this.connectionSource(host), ownerId, reserved);
    if (reserved !== host.reservedGrantId?.(ownerId)) throw new ConflictException('Connection review expired');
    return rows;
  }

  private connectionSource(host: TeamConnectorHost): CandidateLookup {
    if (host.candidates) return host.candidates;
    // A generation-bound host must never fall back to the legacy roster.
    if (host.reservedGrantId || !this.lookup) throw new NotFoundException();
    return this.lookup;
  }

  @Post('connector/confirm')
  @Header('Cache-Control', 'private, no-store')
  async connect(@CurrentUser('userId') ownerId: string, @Body() body: unknown) {
    const host = await this.verifiedHost(ownerId);
    const lookup: CandidateLookup = async (id, team) => {
      await this.verifiedHost(ownerId);
      return this.connectionSource(host)(id, team);
    };
    return this.connections.connect(this.db, lookup, ownerId, body, {
      available: () => this.connector(ownerId) === host,
      reservedGrantId: host.reservedGrantId?.bind(host),
      deliver: async (route, token) => {
        await this.verifiedHost(ownerId);
        const receipt = await host.deliver(route, token);
        await this.verifiedHost(ownerId);
        return receipt;
      },
    });
  }

  // Read-only enrollment history, not a discovery source or proof of access.
  @Get('discord-identities')
  @Header('Cache-Control', 'private, no-store')
  async discordIdentities(@CurrentUser('userId') ownerId: string) {
    if (!ownerId) throw new UnauthorizedException();
    const members = await this.db.goalMcpMember.findMany({
      where: { team: { ownerId, owner: { isDemo: false } }, revokedAt: null,
        issuer: { startsWith: 'discord:' } },
      select: { teamId: true, issuer: true, subject: true, role: true, enrollmentVersion: true, discordDisplay: true, childIncarnation: true },
      orderBy: [{ role: 'asc' }, { subject: 'asc' }],
    });
    const children = new Map<string, Array<{displayName: string; avatarUrl: string}>>();
    for (const member of members) {
      if (!member.childIncarnation || member.role !== 'worker') continue;
      const child = childDisplaySnapshot(member.discordDisplay, member.subject,
        member.childIncarnation, member.enrollmentVersion);
      if (!child || member.teamId !== 'guild_' + child.guildId ||
          member.issuer !== 'discord:' + child.guildId + ':default') continue;
      const key = child.guildId + ':' + child.conversationId;
      const list = children.get(key) ?? [];
      list.push({ displayName: child.profile.alias, avatarUrl: child.profile.avatarUrl });
      children.set(key, list);
    }
    return members.flatMap(({ teamId, issuer, subject, role, enrollmentVersion, discordDisplay, childIncarnation }) => {
      if (childIncarnation) return [];
      const guildId = /^discord:([1-9][0-9]{16,19}):default$/.exec(issuer)?.[1];
      if (!guildId || teamId !== 'guild_' + guildId || !/^[1-9][0-9]{16,19}$/.test(subject)
          || (role !== 'worker' && role !== 'orchestrator')) return [];
      const profiles = displayProfiles(discordDisplay, guildId, subject, enrollmentVersion);
      const subagents = children.get(guildId + ':' + subject);
      return [{ guildId, conversationId: subject, role, ...(profiles.length ? { profiles } : {}),
        ...(subagents?.length ? { subagents } : {}) }];
    });
  }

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
