import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { ownerLinks } from './project-links';
import { EnrollmentReviews } from './team-enrollment-reviews';
import { previewTeamEnrollment } from './team-enrollment-preview';

const url = process.env.WORKROOM_TEST_DATABASE_URL;
test.skipIf(!url)('removal retires only matching consent, including approvals racing removal', async () => {
  const db = new PrismaClient({ datasourceUrl: url });
  const ownerId = randomUUID(), issuer = 'membership-' + randomUUID(), subject = 'fixture';
  const conversationId = '1' + BigInt('0x' + randomUUID().replaceAll('-', '').slice(0, 15)).toString().padStart(19, '0');
  try {
    await db.user.create({ data: { id: ownerId, email: ownerId + '@example.invalid', name: 'Fixture' } });
    const { id: projectId } = await db.workroomProject.create({ data: { ownerId, title: 'Test', outcome: 'Consent' } });
    const { id: teamId } = await db.goalMcpTeam.create({ data: { ownerId } });
    const sibling = await db.goalMcpTeam.create({ data: { ownerId } });
    const other = await db.goalMcpMember.create({ data: { teamId: sibling.id, issuer, subject, role: 'worker' } });
    const lookup = async () => [{ ownerId, teamId, issuer, subject, conversationId, validUntil: new Date(Date.now() + 1800000) }];
    const reviews = new EnrollmentReviews();
    const links = ownerLinks(db, lookup, issuer, () => conversationId);
    async function enroll() {
      let reviewId: string | undefined;
      await previewTeamEnrollment(db, lookup, ownerId, teamId, entry => (reviewId = reviews.open(entry)));
      await reviews.confirm(db, lookup, ownerId, { reviewId, role: 'worker', confirm: true });
      return (await reviews.members(db, ownerId)).find(row => row.teamId === teamId)!;
    }
    const remove = (memberId: string, expectedVersion: number) =>
      reviews.revoke(db, ownerId, { memberId, expectedVersion, confirm: true });
    const approve = (reviewId: string) => links.confirm(ownerId, { reviewId, action: 'allow_project_reads' });
    const { memberId, expectedVersion } = await enroll();
    const selection = { projectId, memberId };
    const { grantId } = await approve((await links.review(ownerId, selection)).reviewId);
    const original = () => db.workroomAgentGrant.findUniqueOrThrow({ where: { id: grantId } });
    await remove(other.id, other.enrollmentVersion);
    expect(await original()).toMatchObject({ revokedAt: null, discordConversationId: conversationId });
    const claim = await links.reviewClaim(ownerId, { ...selection, grantId });
    await remove(memberId, expectedVersion);
    const again = await enroll();
    expect(again.memberId).toBe(memberId);
    expect(again.expectedVersion).toBe(expectedVersion + 1);
    expect(await original()).toMatchObject({ revokedAt: expect.any(Date), discordConversationId: null,
      ownerReadConversationId: conversationId, ownerReadMemberId: memberId, ownerReadEnrollmentVersion: expectedVersion });
    await expect(links.confirmClaim(ownerId, { reviewId: claim.reviewId, action: 'allow_project_claim' })).rejects.toThrow();
    const pending = await links.review(ownerId, selection);
    const [approval, removal] = await Promise.allSettled([approve(pending.reviewId), remove(memberId, again.expectedVersion)]);
    expect(removal.status).toBe('fulfilled');
    if (approval.status === 'rejected') expect(approval.reason).toEqual(new Error('Project review unavailable'));
    expect(await db.workroomAgentGrant.count({ where: { projectId, revokedAt: null } })).toBe(0);
    await enroll();
    const fresh = await approve((await links.review(ownerId, selection)).reviewId);
    expect(fresh.grantId).not.toBe(grantId);
  } finally {
    await db.$transaction([
      db.workroomAgentGrant.deleteMany({ where: { issuer } }),
      db.workroomProject.deleteMany({ where: { ownerId } }),
      db.user.deleteMany({ where: { id: ownerId } }),
    ]).finally(() => db.$disconnect());
  }
}, 20000);
