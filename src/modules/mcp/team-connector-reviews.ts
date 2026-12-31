import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { EnrollmentReviews } from './team-enrollment-reviews';
import { previewTeamEnrollment, type CandidateLookup } from './team-enrollment-preview';
import { issueTeamConnector, type Destination } from './team-connector-issue';

export const TEAM_CONNECTOR_HOST = Symbol('TEAM_CONNECTOR_HOST');
export interface TeamConnectorHost {
  available(): boolean;
  reservedGrantId?(ownerId: string): string;
  candidates?: CandidateLookup;
  // Independent protected owner binding, available before team creation.
  matchesOwner?(ownerId: string, githubId: string): boolean;
  deliver(route: Readonly<Destination>, token: string): Promise<Readonly<Destination>>;
}
const confirm = z.strictObject({
  reviewId: z.uuid(), role: z.enum(['worker', 'orchestrator']), confirm: z.literal(true),
});
const stale = () => new ConflictException('Connection review is stale. Refresh before continuing.');
const scope = 'goals:write' as const;
const lifetimeSeconds = 86400;
type Review = {
  ownerId: string; teamId: string; conversationId: string; issuer: string; subject: string;
  reservedGrantId?: string; authorizedRole?: 'worker' | 'orchestrator';
  expires: number; impact: string; enrollmentReview?: string; memberId?: string; version?: number;
};

// Short-lived single-process owner decisions. Never reuse an enrollment-only approval.
export class TeamConnectorReviews {
  private readonly pending = new Map<string, Review>();
  private readonly enrollments = new EnrollmentReviews();

  async preview(db: PrismaClient, lookup: CandidateLookup, ownerId: string, reservedGrantId?: string) {
    const now = Date.now();
    for (const [key, value] of this.pending) if (value.expires <= now) this.pending.delete(key);
    const teams = await db.goalMcpTeam.findMany({
      where: { ownerId, owner: { isDemo: false } }, select: { id: true },
    });
    const result: Array<Record<string, unknown>> = [];
    for (const { id: teamId } of teams) {
      const rows = await lookup(ownerId, teamId).catch(() => { throw new NotFoundException(); });
      const preview = await previewTeamEnrollment(db, async () => rows, ownerId, teamId,
        this.enrollments.open);
      if (preview.status !== 'ready') throw new NotFoundException();
      for (const card of preview.agents) {
        const { conversationId } = card;
        const row = rows.find(r => r.conversationId === conversationId);
        if (!row || this.pending.size >= 1024) throw stale();
        const { issuer, subject } = row;
        const expires = Math.min(now + 120000, row.validUntil.getTime());
        const entry: Review = { reservedGrantId, authorizedRole: row.authorizedRole, ownerId, teamId, issuer, subject, conversationId, expires,
          impact: JSON.stringify(card) };
        if (card.membership === 'enrolled' && 'memberId' in card) {
          const member = await db.goalMcpMember.findFirst({
            where: { id: card.memberId, teamId, issuer, subject, revokedAt: null, role: card.currentRole },
            select: { id: true, enrollmentVersion: true },
          });
          if (!member) throw stale();
          entry.memberId = member.id;
          entry.version = member.enrollmentVersion;
        } else if ('reviewId' in card && card.reviewId) entry.enrollmentReview = card.reviewId;
        else throw stale();
        const reviewId = randomUUID();
        this.pending.set(reviewId, entry);
        result.push({ ...card, ...(row.authorizedRole ? { authorizedRole: row.authorizedRole } : {}), teamId, reviewId, expires, scope, lifetimeSeconds });
      }
    }
    return result;
  }

  async connect(db: PrismaClient, lookup: CandidateLookup, ownerId: string, body: unknown,
    host: TeamConnectorHost) {
    const input = confirm.safeParse(body);
    if (!input.success) throw new BadRequestException('Explicit team connection approval required');
    const { reviewId, role } = input.data;
    const entry = this.pending.get(reviewId);
    if (!entry || entry.ownerId !== ownerId) throw stale();
    this.pending.delete(reviewId);
    const { issuer, subject, conversationId, teamId, expires } = entry;
    for (const [id, other] of this.pending) {
      if (other.teamId === teamId && other.ownerId === ownerId &&
          other.issuer === issuer && other.subject === subject) this.pending.delete(id);
    }
    const current = () => host.available() && entry.reservedGrantId === host.reservedGrantId?.(ownerId);
    if (expires <= Date.now() || !current() || (entry.authorizedRole && role !== entry.authorizedRole)) throw stale();
    const source = lookup;
    lookup = async (id, team) => {
      if (!current() || id !== ownerId || team !== teamId) throw stale();
      const rows = await source(id, team);
      if (!current() || !rows.some(r => r.conversationId === conversationId && r.issuer === issuer &&
          r.subject === subject && r.authorizedRole === entry.authorizedRole)) throw stale();
      return rows;
    };
    let memberId = entry.memberId;
    let enrollmentVersion = entry.version;
    if (entry.enrollmentReview) {
      const enrolled = await this.enrollments.confirmBound(db, lookup, ownerId,
        { reviewId: entry.enrollmentReview, confirm: true, role });
      memberId = enrolled.memberId;
      enrollmentVersion = enrolled.enrollmentVersion;
    } else {
      const preview = await previewTeamEnrollment(db, lookup, ownerId, teamId, () => undefined);
      if (preview.status !== 'ready' || !preview.agents.some(card =>
        card.currentRole === role && JSON.stringify(card) === entry.impact)) throw stale();
    }
    if (!memberId || enrollmentVersion === undefined) throw stale();
    if (await db.goalMcpGrant.findFirst({
      where: { memberId, membershipVersion: enrollmentVersion, revokedAt: null,
        expiresAt: { gt: new Date() }, scopes: { has: scope } }, select: { id: true },
    })) throw stale();
    try {
      const receipt = await issueTeamConnector(db, {
        consume: async key => key === reviewId && current() ? {
          action: 'issue', ownerId, teamId, issuer, subject, conversationId, memberId,
          enrollmentVersion, role, scope, lifetimeSeconds, validUntil: new Date(expires),
        } : null,
        lookup,
        reservedGrantId: entry.reservedGrantId,
        deliver: (route, token) => host.deliver(route, token),
      }, reviewId);
      return { connected: true, role: receipt.role, expiresAt: receipt.expiresAt };
    } catch {
      // Membership or activation may have committed. Do not retry or auto-revoke.
      throw new ConflictException('Connection uncertain. Reconcile membership and grants before retrying.');
    }
  }
}
