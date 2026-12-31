import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { CandidateLookup } from '../mcp/team-enrollment-preview';
import { resolveWorkroomClaimTarget } from './workroom-agent-mcp-claim-target';

type Route = Parameters<typeof resolveWorkroomClaimTarget>[3];
type DiscordScope = Readonly<{
  guildId: string;
  conversationId: string;
  parentId: string;
  senderId: string;
  accountId: string;
}>;
type NativeAdmission = DiscordScope & Readonly<{ runId: string; capability: 'neon-workroom'; assertCurrent: () => void }>;
type HostPolicy = DiscordScope & Readonly<{
  issuer: string;
  subject: string;
  projectId: string;
  ownerId: string;
  teamId: string;
  memberId: string;
  syntheticTaskId: string;
  route: Route;
}>;
type HostClaimPin = Readonly<Route & {
  projectId: string;
  taskId: string;
  expectedRevision: string;
  grantId: string;
  deliveryRef: string;
  claimVersion: string;
  threadId: string;
  actorId: string;
  guildId: string;
  parentId: string;
  conversationId: string;
  senderId: string;
  accountId: string;
  runId: string;
  issuer: string;
  subject: string;
  ownerId: string;
  teamId: string;
  memberId: string;
  memberVersion: number;
}>;
const request = z.strictObject({ taskId: z.string().regex(/^[\w-]{1,160}$/), expectedRevision: z.string().uuid() });
const discordKeys = ['guildId','conversationId','parentId','senderId','accountId'] as const;
const pinKeys = [
  ...discordKeys,'runId','projectId','taskId','expectedRevision','grantId','deliveryRef','claimVersion','threadId',
  'actorId','instance','boardId','publisherId','assigneeId','issuer','subject','ownerId','teamId','memberId','memberVersion',
] as const satisfies readonly (keyof HostClaimPin)[];

// Host-only composition: neither the policy nor the live admission may come
// from the tool arguments. The public read signer cannot grant claim access.
export function createWorkroomHostClaimAdmission(options: {
  db: Pick<PrismaClient,'$queryRaw'|'goalMcpMember'>;
  lookup: CandidateLookup;
  policy: HostPolicy;
  readAdmission: () => NativeAdmission | undefined;
  enabled: () => boolean;
}) {
  const { db, lookup, readAdmission } = options;
  const { instance, boardId, publisherId, assigneeId } = options.policy.route;
  const policy = Object.freeze({
    ...options.policy, route: Object.freeze({ instance, boardId, publisherId, assigneeId }),
  });
  const matches = (admission: NativeAdmission | undefined): admission is NativeAdmission =>
    !!admission?.runId && admission.capability === 'neon-workroom' && discordKeys.every(k => admission[k] === policy[k]);

  const member = () => db.goalMcpMember.findMany({
    where: { issuer: policy.issuer, subject: policy.subject, revokedAt: null, team: { ownerId: policy.ownerId } },
    take: 2, select: { id: true, teamId: true, enrollmentVersion: true },
  });

  async function authorize(input: unknown) {
    try {
      const parsed = request.safeParse(input);
      if (!options.enabled() || !parsed.success || parsed.data.taskId !== policy.syntheticTaskId) return null;
      const admission = readAdmission();
      if (!matches(admission)) return null;
      const runId = admission.runId;
      const assertRunCurrent = () => {
        const current = readAdmission();
        if (!options.enabled() || !matches(current) || current.runId !== runId) throw new Error('Workroom run no longer current');
        admission.assertCurrent();
        current.assertCurrent();
      };
      assertRunCurrent();
      const before = await member();
      if (before.length !== 1 || before[0].id !== policy.memberId || before[0].teamId !== policy.teamId) return null;
      const live = await lookup(policy.ownerId,policy.teamId);
      const relevant = live.filter(row => row.conversationId === policy.conversationId || row.subject === policy.subject);
      const hit = relevant[0];
      if (relevant.length !== 1 || !hit || hit.conversationId !== policy.conversationId || hit.subject !== policy.subject
        || hit.issuer !== policy.issuer || hit.ownerId !== policy.ownerId || hit.teamId !== policy.teamId) return null;
      const until = hit.validUntil.getTime();
      if (!(until > Date.now())) return null;
      assertRunCurrent();
      const binding = { issuer: policy.issuer, subject: policy.subject, projectId: policy.projectId,
        discordConversationId: policy.conversationId };
      const [target, grants, after] = await Promise.all([
        resolveWorkroomClaimTarget(db,binding,parsed.data,policy.route),
        db.$queryRaw<{id:string;version:string}[]>`
          SELECT g.id,g."ownerClaimVersion" AS version FROM "WorkroomAgentGrant" g
          JOIN "WorkroomProject" p ON p.id=g."projectId" JOIN "User" u ON u.id=p."ownerId" AND NOT u."isDemo"
          WHERE p.id=${policy.projectId} AND u.id=${policy.ownerId} AND g.issuer=${policy.issuer} AND g.subject=${policy.subject}
          AND g."ownerReadMemberId"=${before[0].id} AND g."ownerReadEnrollmentVersion"=${before[0].enrollmentVersion}
          AND g."ownerReadConversationId"=${policy.conversationId}
          AND g."discordConversationId"=${policy.conversationId} AND g."canReadTasks" AND NOT g."canClaimTasks"
          AND NOT g."canUpdateTasks" AND NOT g."canAssignTasks" AND NOT g."canBeAssignedTasks"
          AND g."revokedAt" IS NULL AND g."expiresAt">(statement_timestamp() AT TIME ZONE 'UTC')
          AND g."ownerClaimExpiresAt">(statement_timestamp() AT TIME ZONE 'UTC')
        `,
        member(),
      ]);
      const grant = grants[0];
      if (!target?.claimVersion || grants.length !== 1 || grant.id !== target.grantId || grant.version !== target.claimVersion
        || after.length !== 1 || after[0].id !== before[0].id || after[0].teamId !== before[0].teamId
        || after[0].enrollmentVersion !== before[0].enrollmentVersion || until <= Date.now()) return null;
      assertRunCurrent();
      const pin: HostClaimPin = Object.freeze({
        ...policy.route, actorId: policy.route.assigneeId, projectId: policy.projectId, ...parsed.data,
        grantId: target.grantId, deliveryRef: target.deliveryRef, threadId: target.threadId, claimVersion: target.claimVersion,
        guildId: policy.guildId, parentId: policy.parentId, conversationId: policy.conversationId, senderId: policy.senderId,
        accountId: policy.accountId, runId, issuer: policy.issuer, subject: policy.subject,
        ownerId: policy.ownerId, teamId: policy.teamId, memberId: policy.memberId, memberVersion: after[0].enrollmentVersion,
      });
      return { pin, assertRunCurrent };
    } catch {
      return null;
    }
  }

  return {
    authorize,
    async recheck(original: HostClaimPin) {
      const current = await authorize({ taskId: original.taskId, expectedRevision: original.expectedRevision });
      if (!current || !pinKeys.every(key => current.pin[key] === original[key])) return null;
      return current;
    },
  };
}
