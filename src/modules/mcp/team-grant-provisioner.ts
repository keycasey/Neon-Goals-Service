import { type GoalMcpRole, Prisma, type PrismaClient } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { hashMcpToken } from './mcp-auth.guard';

type Scope = 'goals:read' | 'goals:write';
type Binding = Readonly<{ ownerId: string; teamId: string; issuer: string; subject: string }>;
type Authorization = Readonly<{ ownerId: string; teamId: string; validUntil: Date }> & (
  | Readonly<{ action: 'issue'; issuer: string; subject: string; scope: Scope; lifetimeSeconds: number }>
  | Readonly<{ action: 'revoke'; grantId: string }>
  | Readonly<{ action: 'enroll_member'; issuer: string; subject: string; role?: GoalMcpRole; expectedVersion: number | null }>
  | Readonly<{ action: 'revoke_member'; issuer: string; subject: string; expectedVersion: number }>
);
type Enrollment = Binding & Readonly<{ revokedAt: Date | null; validUntil: Date | null }>;
type GrantReceipt = Readonly<{
  grantId: string;
  teamId: string;
  memberId: string;
  role: GoalMcpRole;
  scope: Scope;
  expiresAt: Date;
}>;

export const TEAM_GRANT_MAX_SECONDS = 7 * 24 * 60 * 60;
const INACTIVE = new Date(0);
const validVersion = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647;
const memberReceipt = { id: true, teamId: true, role: true, enrollmentVersion: true } as const;
const validText = (value: string) => typeof value === 'string' && value.length > 0 && value.trim() === value;
const validAfter = (value: Date, now: number) => value instanceof Date && value.getTime() > now;

type ErrorCode = 'not_authorized' | 'verification_unavailable' | 'secret_delivery_failed' | 'activation_failed';

// Fixed messages; never propagate adapter errors, proof contents, or bearer material.
export class TeamGrantProvisioningError extends Error {
  constructor(readonly code: ErrorCode, readonly grantId?: string) {
    super(code);
    this.name = 'TeamGrantProvisioningError';
  }
}

type TrustedAdapters<Proof> = {
  // Verify independent owner authority for this exact action and all its fields.
  // Do not implement this by echoing request data, roster results, or a verified flag.
  verifyOwnerAuthorization: (proof: Proof) => Promise<Authorization | null>;
  // Authoritative, independently verified enrollments only. Preserve ambiguity:
  // return all matches, not the first one or a display-name/roster fallback.
  resolveEnrollments: (binding: Binding) => Promise<readonly Enrollment[]>;
  // Optional host reservation. Database uniqueness prevents a second issuance
  // for this generation even after interrupted or uncertain delivery.
  reservedGrantId?: string;
  // Durable, private, acknowledged write for this bound connector; never log token.
  putSecret: (destination: Binding & Readonly<{ grantId: string }>, token: string) => Promise<void>;
};

/** Internal only. No default adapters, Nest provider, CLI, HTTP route or MCP tool. */
export function createTeamGrantProvisioner<Proof>(
  db: Pick<PrismaClient, 'goalMcpMember' | 'goalMcpGrant' | '$transaction'>,
  adapters: TrustedAdapters<Proof>,
) {
  async function authorize(proof: Proof) {
    let result: Authorization | null;
    try {
      result = await adapters.verifyOwnerAuthorization(proof);
    } catch {
      throw new TeamGrantProvisioningError('verification_unavailable');
    }
    if (!result || !validText(result.ownerId) || !validText(result.teamId)
      || !validAfter(result.validUntil, Date.now())) {
      throw new TeamGrantProvisioningError('not_authorized');
    }
    return { ...result, validUntil: result.validUntil.getTime() };
  }

  async function exactEnrollmentExpiry(binding: Binding): Promise<number> {
    const { ownerId, teamId, issuer, subject } = binding;
    let enrollments: readonly Enrollment[];
    try {
      enrollments = await adapters.resolveEnrollments(binding);
    } catch {
      throw new TeamGrantProvisioningError('verification_unavailable');
    }
    const enrollment = enrollments.length === 1 ? enrollments[0] : undefined;
    if (!enrollment || enrollment.ownerId !== ownerId || enrollment.teamId !== teamId
      || enrollment.issuer !== issuer || enrollment.subject !== subject || enrollment.revokedAt !== null
      || (enrollment.validUntil !== null && !validAfter(enrollment.validUntil, Date.now()))) {
      throw new TeamGrantProvisioningError('not_authorized');
    }
    return enrollment.validUntil?.getTime() ?? Infinity;
  }

  function exactBinding(approval: Binding): Binding {
    const { ownerId, teamId, issuer, subject } = approval;
    if (!validText(issuer) || !validText(subject)) throw new TeamGrantProvisioningError('not_authorized');
    return Object.freeze({ ownerId, teamId, issuer, subject });
  }

  return {
    async enrollMember(proof: Proof) {
      const approval = await authorize(proof);
      if (approval.action !== 'enroll_member'
        || (approval.expectedVersion !== null && !validVersion(approval.expectedVersion))
        || (approval.role !== undefined && approval.role !== 'worker' && approval.role !== 'orchestrator')) {
        throw new TeamGrantProvisioningError('not_authorized');
      }
      const binding = exactBinding(approval);
      const deadline = Math.min(approval.validUntil, await exactEnrollmentExpiry(binding));
      const { ownerId, teamId, issuer, subject } = binding;
      // Only the verified approval can name an orchestrator. No caller role override.
      const role = approval.role ?? 'worker';
      return db.$transaction(async tx => {
        const team = await tx.goalMcpTeam.findUnique({
          where: { id_ownerId: { id: teamId, ownerId } }, select: { id: true },
        });
        if (!team || deadline <= Date.now()) throw new TeamGrantProvisioningError('not_authorized');
        const key = { teamId_issuer_subject: { teamId, issuer, subject } };
        const current = await tx.goalMcpMember.findUnique({
          where: key, select: { id: true, revokedAt: true, enrollmentVersion: true },
        });
        if (deadline <= Date.now()) throw new TeamGrantProvisioningError('not_authorized');
        if (!current && approval.expectedVersion === null) {
          return tx.goalMcpMember.create({ data: { teamId, issuer, subject, role }, select: memberReceipt });
        }
        if (!current?.revokedAt || current.enrollmentVersion !== approval.expectedVersion) {
          throw new TeamGrantProvisioningError('not_authorized');
        }
        // Keep the member ID and its goal/identity links; old grants retain their prior version.
        return tx.goalMcpMember.update({
          where: { id: current.id, enrollmentVersion: current.enrollmentVersion, revokedAt: { not: null } },
          data: { revokedAt: null, role },
          select: memberReceipt,
        });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    },

    async revokeMember(proof: Proof): Promise<boolean> {
      const approval = await authorize(proof);
      if (approval.action !== 'revoke_member' || !validVersion(approval.expectedVersion)) {
        throw new TeamGrantProvisioningError('not_authorized');
      }
      const { ownerId, teamId, issuer, subject } = exactBinding(approval);
      // Revocation must work even when upstream enrollment is gone.
      const expectedVersion = approval.expectedVersion;
      return db.$transaction(async tx => {
        const revokedAt = new Date();
        const members = await tx.goalMcpMember.updateManyAndReturn({
          where: { teamId, issuer, subject, team: { ownerId }, revokedAt: null,
            enrollmentVersion: expectedVersion },
          data: { revokedAt, enrollmentVersion: { increment: 1 } },
          select: { id: true },
        });
        if (!members.length) return false;
        // Never infer a team from the principal alone. Keep review history and
        // assignment references, releasing only the removed membership's route.
        await tx.workroomAgentGrant.updateMany({
          where: { ownerReadMemberId: members[0].id, ownerReadEnrollmentVersion: expectedVersion,
            issuer, subject, project: { ownerId }, revokedAt: null },
          data: { revokedAt, discordConversationId: null },
        });
        return true;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    },

    async issue(proof: Proof): Promise<GrantReceipt> {
      const approval = await authorize(proof);
      if (approval.action !== 'issue' || !validText(approval.issuer) || !validText(approval.subject)
        || (approval.scope !== 'goals:read' && approval.scope !== 'goals:write')
        || !Number.isSafeInteger(approval.lifetimeSeconds)
        || approval.lifetimeSeconds < 1 || approval.lifetimeSeconds > TEAM_GRANT_MAX_SECONDS) {
        throw new TeamGrantProvisioningError('not_authorized');
      }
      const { ownerId, teamId, issuer, subject, scope, lifetimeSeconds } = approval;
      const binding = Object.freeze({ ownerId, teamId, issuer, subject });
      const enrollmentExpiry = await exactEnrollmentExpiry(binding);
      const memberFilter = { teamId, issuer, subject, revokedAt: null, team: { ownerId } };
      const member = await db.goalMcpMember.findFirst({
        where: memberFilter,
        select: { id: true, role: true, enrollmentVersion: true },
      });
      if (!member || (member.role !== 'worker' && member.role !== 'orchestrator')) {
        throw new TeamGrantProvisioningError('not_authorized');
      }
      const now = Date.now();
      const expiration = Math.min(now + lifetimeSeconds * 1000, enrollmentExpiry);
      if (approval.validUntil <= now || expiration <= now) {
        throw new TeamGrantProvisioningError('not_authorized');
      }
      const expiresAt = new Date(expiration);
      const reserved = adapters.reservedGrantId;
      if (reserved !== undefined && !/^tg_[0-9a-f]{64}$/.test(reserved)) {
        throw new TeamGrantProvisioningError('not_authorized');
      }
      const token = `ngteam_${randomBytes(32).toString('base64url')}`;
      // A crash, ambiguous sink write or rejected activation leaves an expired,
      // unusable row even if the sink already received the token.
      const { id: grantId } = await db.goalMcpGrant.create({
        select: { id: true },
        data: {
          ...(reserved === undefined ? {} : { id: reserved }),
          memberId: member.id, membershipVersion: member.enrollmentVersion,
          tokenHash: hashMcpToken(token), scopes: [scope], expiresAt: INACTIVE,
        },
      });
      try {
        await adapters.putSecret(Object.freeze({ ...binding, grantId }), token);
      } catch {
        throw new TeamGrantProvisioningError('secret_delivery_failed', grantId);
      }
      try {
        const activateAt = Date.now();
        if (approval.validUntil <= activateAt || expiration <= activateAt) {
          throw new TeamGrantProvisioningError('not_authorized');
        }
        const result = await db.goalMcpGrant.updateMany({
          where: {
            id: grantId, revokedAt: null, expiresAt: INACTIVE,
            member: { ...memberFilter, id: member.id, role: member.role, enrollmentVersion: member.enrollmentVersion },
          },
          data: { expiresAt },
        });
        if (result.count !== 1) throw new TeamGrantProvisioningError('not_authorized');
      } catch {
        // A lost DB response can hide a committed activation. Do not retry
        // issuance blindly; the authorized owner can revoke by this safe ID.
        throw new TeamGrantProvisioningError('activation_failed', grantId);
      }
      return { grantId, teamId, memberId: member.id, role: member.role, scope, expiresAt };
    },

    async revoke(proof: Proof): Promise<boolean> {
      const approval = await authorize(proof);
      if (approval.action !== 'revoke' || !validText(approval.grantId)) {
        throw new TeamGrantProvisioningError('not_authorized');
      }
      // Keep remediation possible after upstream enrollment/member expiry or revocation.
      const result = await db.goalMcpGrant.updateMany({
        where: {
          id: approval.grantId, revokedAt: null,
          member: { teamId: approval.teamId, team: { ownerId: approval.ownerId } },
        },
        data: { revokedAt: new Date() },
      });
      return result.count === 1;
    },
  };
}
