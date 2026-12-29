-- Historical grants have no trustworthy membership attribution. Never guess
-- from issuer/subject: sibling teams can share both. No changes to legacy grants.
ALTER TABLE "WorkroomAgentGrant"
  ADD COLUMN "ownerReadMemberId" TEXT,
  ADD COLUMN "ownerReadEnrollmentVersion" INTEGER,
  ADD CONSTRAINT "WorkroomAgentGrant_read_binding_pair" CHECK (
    ("ownerReadMemberId" IS NULL AND "ownerReadEnrollmentVersion" IS NULL)
    OR ("ownerReadMemberId" IS NOT NULL AND "ownerReadEnrollmentVersion" IS NOT NULL
        AND "ownerReadEnrollmentVersion" >= 0 AND "ownerReadConversationId" IS NOT NULL)
  );
CREATE INDEX "WorkroomAgentGrant_ownerReadMemberId_idx" ON "WorkroomAgentGrant" ("ownerReadMemberId");
