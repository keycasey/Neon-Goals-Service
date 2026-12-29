import { NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { PrismaClient } from '@prisma/client';
import type { CandidateLookup } from '../mcp/team-enrollment-preview';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
export const filing = z.strictObject({
  epicId: id, requestId: id, title: z.string().trim().min(1).max(500),
  acceptance: z.string().trim().min(1).max(5000), points: z.number().int().min(1).max(20).optional(),
});
type Filing = z.infer<typeof filing>;
export function filingDigest(f: Filing) {
  return createHash('sha256').update(JSON.stringify([
    f.epicId, f.requestId, f.title, f.acceptance, f.points ?? null,
  ])).digest('hex');
}

type Actor = { issuer: string; subject: string; conversationId: string; projectId: string; grantId: string; exp: number };

export async function fileItem(db: PrismaClient, lookup: CandidateLookup, actor: Actor, input: Filing) {
  const { issuer, subject, conversationId, projectId, grantId, exp } = actor;
  const grant = await db.workroomAgentGrant.findFirstOrThrow({
    where: { id: grantId, projectId, issuer, subject, discordConversationId: conversationId,
      ownerReadConversationId: conversationId, canCreateTasks: true, canReadTasks: true,
      revokedAt: null, expiresAt: { gt: new Date() }, project: { owner: { isDemo: false } } },
    select: { ownerCreationVersion: true, ownerReadMemberId: true, ownerReadEnrollmentVersion: true, project: { select: { ownerId: true } } },
  });
  const { ownerId } = grant.project;
  const members = await db.goalMcpMember.findMany({
    where: { issuer, subject, revokedAt: null, team: { ownerId } }, take: 2,
  });
  const member = members[0];
  if (members.length !== 1 || member.id !== grant.ownerReadMemberId ||
      member.enrollmentVersion !== grant.ownerReadEnrollmentVersion) throw new NotFoundException();
  const pin = (await lookup(ownerId, member.teamId)).find(p => p.ownerId === ownerId && p.teamId === member.teamId &&
    p.issuer === issuer && p.subject === subject && p.conversationId === conversationId);
  if (!pin) throw new NotFoundException();

  // Never hold DB locks across the broker call. Revalidate its exact subject and
  // enrollment under lock, then use the unique project key to serialize retries.
  return db.$transaction(async tx => {
    const [current] = await tx.$queryRaw<{ expiresAt: Date }[]>`
      SELECT g."expiresAt" FROM "GoalMcpMember" m
      JOIN "GoalMcpTeam" t ON t.id=m."teamId"
      JOIN "WorkroomProject" p ON p."ownerId"=t."ownerId"
      JOIN "User" u ON u.id=p."ownerId" AND NOT u."isDemo"
      JOIN "WorkroomAgentGrant" g ON g."projectId"=p.id AND g."ownerReadMemberId"=m.id
      JOIN "WorkroomEpic" e ON e."projectId"=p.id AND e.id=${input.epicId}
      WHERE m.id=${member.id} AND m."teamId"=${member.teamId} AND m."revokedAt" IS NULL
        AND m."enrollmentVersion"=${member.enrollmentVersion} AND g."ownerReadEnrollmentVersion"=m."enrollmentVersion"
        AND m.issuer=${issuer} AND m.subject=${subject} AND g.issuer=m.issuer AND g.subject=m.subject
        AND p.id=${projectId} AND u.id=${ownerId} AND g.id=${grantId}
        AND g."discordConversationId"=${conversationId} AND g."ownerReadConversationId"=${conversationId}
        AND g."canReadTasks" AND g."canCreateTasks" AND g."revokedAt" IS NULL
      AND g."ownerCreationVersion" IS NOT DISTINCT FROM ${grant.ownerCreationVersion}::uuid
      FOR SHARE OF m,t,p,u,g,e`;
    const valid = () => current && Date.now() < Math.min(exp * 1000, pin.validUntil.getTime(), current.expiresAt.getTime());
    if (!valid()) throw new NotFoundException();
    const { requestId: filingKey, epicId, title, acceptance, points = null } = input;
    const data = { projectId, creatorGrantId: grantId, filingKey, epicId, title, acceptance, points };
    await tx.workroomTask.createMany({ data: [{ ...data, filedAt: new Date() }], skipDuplicates: true });
    // Separate statement sees a concurrent winner without firing the revision trigger.
    const { assigneeGrantId, ...item } = await tx.workroomTask.findFirstOrThrow({
      where: data, select: { id: true, projectId: true, title: true, state: true, assigneeGrantId: true,
        revision: true, epicId: true, points: true },
    });
    if (!valid()) throw new NotFoundException();
    return { item: { ...item, assigneeId: assigneeGrantId } };
  });
}
