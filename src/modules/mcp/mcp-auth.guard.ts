import { currentChildChain } from "./team-child-approval";
import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ThrottlerException, ThrottlerStorageService } from '@nestjs/throttler';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { Request } from 'express';
import type { TeamGoalAccess } from '../goals/application/team-goal-access';
import { PrismaService } from '../../config/prisma.service';
import { McpOAuthService, mcpFeatureEnabled } from './mcp-oauth.service';

export type McpPrincipal = {
  userId: string;
  grantId: string;
  scopes: string[];
  teamAccess?: TeamGoalAccess;
};

export type McpRequest = Request & { mcpPrincipal?: McpPrincipal };

export const hashMcpToken = (token: string) =>
  createHash('sha256').update(token).digest('hex');

@Injectable()
export class McpAuthGuard implements CanActivate {
  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly oauth: McpOAuthService,
  ) {}

  private readonly logger = new Logger(McpAuthGuard.name);
  private readonly traffic = new ThrottlerStorageService();

  onModuleDestroy() {
    this.traffic.onApplicationShutdown();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<McpRequest>();
    if (req.method !== 'POST') return this.authenticate(context);
    try {
      await this.authenticate(context);
    } catch (error) {
      if (error instanceof UnauthorizedException || error instanceof ForbiddenException) {
        await this.checkTraffic(context, ['denied', req.ip], 10);
      }
      throw error;
    }
    const principal = req.mcpPrincipal!;
    const team = principal.teamAccess;
    await this.checkTraffic(context, team ? ['member', team.teamId, team.memberId]
      : ['grant', principal.userId, principal.grantId], 600);
    return true;
  }

  private async checkTraffic(context: ExecutionContext, key: unknown[], limit: number) {
    const result = await this.traffic.increment(JSON.stringify(key), 60_000, limit, 60_000, 'mcp');
    if (result.isBlocked) {
      context.switchToHttp().getResponse().setHeader('Retry-After', String(result.timeToBlockExpire));
      throw new ThrottlerException();
    }
  }

  private async authenticate(context: ExecutionContext): Promise<boolean> {
    if (!mcpFeatureEnabled(this.config, 'MCP_ENABLED')) {
      throw new NotFoundException();
    }
    const request = context.switchToHttp().getRequest<McpRequest>();
    const response = context.switchToHttp().getResponse();
    const challenge = (details?: string) => {
      const metadata = mcpFeatureEnabled(this.config, 'MCP_OAUTH_ENABLED')
        ? ` resource_metadata="${this.oauth.issuer}/.well-known/oauth-protected-resource"`
        : '';
      response.setHeader(
        'WWW-Authenticate',
        `Bearer${metadata}${details ? `${metadata ? ',' : ''} ${details}` : ''}`,
      );
    };
    const authorization = request.headers.authorization;
    if (!authorization?.startsWith('Bearer ')) {
      challenge(`scope="goals:read goals:write"`);
      throw new UnauthorizedException('Bearer token required');
    }
    const token = authorization.slice('Bearer '.length).trim();
    let principal: McpPrincipal | null = null;
    let rejection = token ? 'unsupported_or_disabled_credential' : 'empty_bearer';

    if (mcpFeatureEnabled(this.config, 'MCP_OAUTH_ENABLED') && token.startsWith('ngat_')) {
      principal = await this.oauth.resolveAccessToken(token);
      // OAuth resolver records the specific reason.
      rejection = 'oauth_resolver';
    }

    // Separate Neon-issued agent grants. No human OAuth or Workroom credential fallback.
    if (this.config.get('MCP_TEAM_GRANTS_ENABLED') === 'true' && /^ngteam_[A-Za-z0-9_-]{43}$/.test(token)) {
      const grant = await this.prisma.goalMcpGrant.findUnique({
        where: { tokenHash: hashMcpToken(token) },
        include: { member: { include: { team: true } } },
      });
      const now = new Date();
      if (grant && !grant.revokedAt && grant.expiresAt > now && !grant.member.revokedAt
        && grant.membershipVersion === grant.member.enrollmentVersion
        && (grant.member.childIncarnation == null || await currentChildChain(
          this.prisma, grant.member.team.ownerId, grant.id, grant.member.id, grant.member.childIncarnation, grant.scopes,
        ))) {
        const { member } = grant;
        principal = {
          userId: member.team.ownerId,
          grantId: grant.id,
          scopes: grant.scopes,
          teamAccess: { userId: member.team.ownerId, teamId: member.teamId, memberId: member.id, role: member.role,
            ...(this.config.get('MCP_OWNER_READ_TEAM_ID') === member.teamId && { readOwnerGoals: true }) },
        };
      } else {
        rejection = !grant ? 'team_token_not_found' : grant.revokedAt ? 'team_revoked'
          : grant.expiresAt <= now ? 'team_expired' : grant.member.revokedAt ? 'team_member_revoked'
          : 'team_membership_version_mismatch';
      }
    }

    if (!principal && this.config.get('MCP_PERSONAL_GRANTS_ENABLED') === 'true' && token.startsWith('ngmcp_')) {
      const grant = await this.prisma.mcpPersonalGrant.findUnique({
        where: { tokenHash: hashMcpToken(token) },
      });
      const now = new Date();
      if (grant && !grant.revokedAt && grant.expiresAt > now) {
        principal = { userId: grant.userId, grantId: grant.id, scopes: grant.scopes };
        await this.prisma.mcpPersonalGrant.update({
          where: { id: grant.id },
          data: { lastUsedAt: new Date() },
        });
      } else {
        rejection = !grant ? 'personal_token_not_found' : grant.revokedAt ? 'personal_revoked' : 'personal_expired';
      }
    }

    if (!principal) {
      if (rejection !== 'oauth_resolver') {
        this.logger.warn(`mcp_auth_rejected stage=access reason=${rejection}`);
      }
      challenge('error="invalid_token"');
      throw new UnauthorizedException('Grant is invalid, expired, or revoked');
    }

    const method = (request.body as any)?.method;
    const toolName = method === 'tools/call' ? (request.body as any)?.params?.name : undefined;
    const writeTools = new Set([
      'create_goal',
      'update_goal',
      'set_goal_status',
      'add_goal_task',
      'update_goal_task',
      'remove_goal_task',
      'assign_goal',
      'create_wishlist_item',
      'create_todo',
      'update_todo',
    ]);
    const requiredScope = writeTools.has(toolName) ? 'goals:write' :
      toolName === 'get_team_goal_context' || toolName === 'list_goals' || toolName === 'get_goal' || toolName === 'list_wishlist_items' || toolName === 'list_todos'
        ? 'goals:read'
        : null;
    const hasRequiredScope = requiredScope === 'goals:read'
      ? principal.scopes.includes('goals:read') || principal.scopes.includes('goals:write')
      : requiredScope ? principal.scopes.includes(requiredScope) : true;
    if (!hasRequiredScope) {
      challenge(`error="insufficient_scope", scope="${requiredScope}"`);
      throw new ForbiddenException(`Missing required scope: ${requiredScope}`);
    }
    if (!principal.scopes.includes('goals:read') && !principal.scopes.includes('goals:write')) {
      challenge('error="insufficient_scope", scope="goals:read goals:write"');
      throw new ForbiddenException('Grant has no goal scopes');
    }

    if (principal.teamAccess && ['list_wishlist_items', 'create_wishlist_item', 'list_todos', 'create_todo', 'update_todo'].includes(toolName)) {
      throw new ForbiddenException('Personal tools are unavailable to team agents');
    }

    request.mcpPrincipal = principal;
    return true;
  }
}
