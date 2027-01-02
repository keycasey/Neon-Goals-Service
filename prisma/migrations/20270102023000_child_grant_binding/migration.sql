-- CreateTable
CREATE TABLE "GoalMcpChildApproval" (
    "grantId" TEXT NOT NULL,
    "parentGrantId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "guildId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "issuer" TEXT NOT NULL,
    "subjectId" UUID NOT NULL,
    "incarnationId" UUID NOT NULL,
    "parentSubjectId" UUID NOT NULL,
    "parentIncarnationId" UUID NOT NULL,
    "memberId" TEXT NOT NULL,
    "enrollmentVersion" INTEGER NOT NULL,
    "scope" TEXT NOT NULL,
    "revision" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GoalMcpChildApproval_pkey" PRIMARY KEY ("grantId")
);

-- CreateIndex
CREATE INDEX "GoalMcpChildApproval_ownerId_teamId_subjectId_incarnationId_idx" ON "GoalMcpChildApproval"("ownerId", "teamId", "subjectId", "incarnationId");

-- AddForeignKey
ALTER TABLE "GoalMcpChildApproval" ADD CONSTRAINT "GoalMcpChildApproval_grantId_fkey" FOREIGN KEY ("grantId") REFERENCES "GoalMcpGrant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GoalMcpChildApproval" ADD CONSTRAINT "GoalMcpChildApproval_parentGrantId_fkey" FOREIGN KEY ("parentGrantId") REFERENCES "GoalMcpGrant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "GoalMcpMember"
  ADD COLUMN "childIncarnation" UUID,
  ADD COLUMN "childParentSubject" UUID,
  ADD COLUMN "childParentIncarnation" UUID,
  ADD CONSTRAINT "subagent_worker_only" CHECK (
    num_nonnulls("childIncarnation","childParentSubject","childParentIncarnation") = 0 OR
    (num_nonnulls("childIncarnation","childParentSubject","childParentIncarnation") = 3
      AND "role" = 'worker' AND "subject" <> "childParentSubject"::text)
  );
