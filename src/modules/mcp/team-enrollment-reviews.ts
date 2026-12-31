import { BadRequestException, ConflictException } from '@nestjs/common';
import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { previewTeamEnrollment, type CandidateLookup, type EnrollmentSnapshot } from './team-enrollment-preview';
import { createTeamGrantProvisioner, TeamGrantProvisioningError } from './team-grant-provisioner';

const decision = z.strictObject({
  reviewId: z.uuid(), role: z.enum(['worker', 'orchestrator']), confirm: z.literal(true),
});

const removal = z.strictObject({
  memberId: z.string().min(1).max(128), expectedVersion: z.int().nonnegative(), confirm: z.literal(true),
});

const activeFor = (ownerId: string) => ({
  revokedAt: null, team: { ownerId, owner: { isDemo: false } },
});

// Opt-in, single-process review store. Restart discards pending decisions.
// Not registered in McpModule. This adapter can enroll or revoke only, never issue grants.
export class EnrollmentReviews {
  private readonly pending = new Map<string, EnrollmentSnapshot>();

  readonly open = (snapshot: EnrollmentSnapshot) => {
    const now = Date.now();
    for (const [id, entry] of this.pending) if (entry.expires <= now) this.pending.delete(id);
    if (this.pending.size >= 1024 || snapshot.expires <= now) return undefined;
    const id = randomUUID();
    this.pending.set(id, { ...snapshot, expires: Math.min(snapshot.expires, now + 120000) });
    return id;
  };

  async members(db: PrismaClient, ownerId: string) {
    const rows = await db.goalMcpMember.findMany({
      where: activeFor(ownerId),
      orderBy: [{ teamId: 'asc' }, { id: 'asc' }],
      select: {
        id: true, teamId: true, enrollmentVersion: true, role: true,
        _count: { select: { goals: { where: { userId: ownerId } } } },
      },
    });
    return rows.map(({ id, teamId, enrollmentVersion, role, _count }) => ({
      memberId: id, teamId, expectedVersion: enrollmentVersion, role, assignedGoals: _count.goals,
    }));
  }

  async revoke(db: PrismaClient, ownerId: string, body: unknown) {
    const input = removal.safeParse(body);
    if (!input.success) throw new BadRequestException('Explicit membership removal required');
    const { memberId, expectedVersion } = input.data;
    const stale = () => new ConflictException('Membership is no longer current');
    const member = await db.goalMcpMember.findFirst({
      where: { ...activeFor(ownerId), id: memberId, enrollmentVersion: expectedVersion },
      select: { issuer: true, subject: true, teamId: true },
    });
    if (!member) throw stale();
    const provisioner = createTeamGrantProvisioner<string>(db, {
      verifyOwnerAuthorization: async id => id === memberId ? {
        action: 'revoke_member', ownerId, ...member, expectedVersion,
        validUntil: new Date(Date.now() + 30000),
      } : null,
      resolveEnrollments: async () => [],
      putSecret: async () => { throw new Error('Revocation only'); },
    });
    if (!await provisioner.revokeMember(memberId)) throw stale();
    return { revoked: true };
  }

  async confirm(db: PrismaClient, lookup: CandidateLookup, ownerId: string, body: unknown) {
    const { role } = await this.confirmBound(db, lookup, ownerId, body);
    return { enrolled: true, role };
  }

  async confirmBound(db: PrismaClient, lookup: CandidateLookup, ownerId: string, body: unknown) {
    const input = decision.safeParse(body);
    if (!input.success) throw new BadRequestException('Explicit enrollment decision required');
    const { reviewId, role } = input.data;
    const entry = this.pending.get(reviewId);
    const stale = () => new ConflictException('Review is no longer current');
    if (!entry || entry.ownerId !== ownerId) throw stale();
    this.pending.delete(reviewId);
    if (entry.expires <= Date.now() || !await db.user.findFirst({
      where: { id: ownerId, isDemo: false }, select: { id: true },
    })) throw stale();
    const { teamId, issuer, subject, expectedVersion } = entry;
    const provisioner = createTeamGrantProvisioner<string>(db, {
      verifyOwnerAuthorization: async id => id === reviewId ? {
        action: 'enroll_member', ownerId, teamId, issuer, subject, expectedVersion, role,
        validUntil: new Date(entry.expires),
      } : null,
      resolveEnrollments: async binding => {
        let expires = 0;
        await previewTeamEnrollment(db, lookup, ownerId, teamId, fresh => {
          if (fresh.conversationId === entry.conversationId && fresh.issuer === issuer
            && fresh.subject === subject && fresh.expectedVersion === expectedVersion
            && fresh.impact === entry.impact) expires = fresh.expires;
          return undefined;
        });
        return expires ? [{ ...binding, revokedAt: null, validUntil: new Date(expires) }] : [];
      },
      putSecret: async () => { throw new Error('Enrollment only'); },
    });
    try {
      const member = await provisioner.enrollMember(reviewId);
      return { role: member.role, memberId: member.id, enrollmentVersion: member.enrollmentVersion };
    } catch (error) {
      if (error instanceof TeamGrantProvisioningError) throw stale();
      throw error;
    }
  }
}
