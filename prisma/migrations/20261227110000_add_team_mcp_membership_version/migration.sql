ALTER TABLE "GoalMcpMember" ADD COLUMN "enrollmentVersion" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "GoalMcpGrant" ADD COLUMN "membershipVersion" INTEGER NOT NULL DEFAULT 0;

-- Existing active memberships/grants remain at zero. Never revive grants for
-- memberships already revoked before versioning was introduced.
UPDATE "GoalMcpMember" SET "enrollmentVersion" = 1 WHERE "revokedAt" IS NOT NULL;
