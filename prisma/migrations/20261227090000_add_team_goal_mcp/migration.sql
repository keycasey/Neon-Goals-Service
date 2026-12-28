-- CreateEnum
CREATE TYPE "GoalMcpRole" AS ENUM ('orchestrator', 'worker');

-- AlterTable
ALTER TABLE "Goal" ADD COLUMN     "mcpAssigneeId" TEXT,
ADD COLUMN     "mcpTeamId" TEXT;

-- CreateTable
CREATE TABLE "GoalMcpTeam" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,

    CONSTRAINT "GoalMcpTeam_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GoalMcpMember" (
    "id" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "issuer" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "role" "GoalMcpRole" NOT NULL,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "GoalMcpMember_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GoalMcpGrant" (
    "id" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "scopes" TEXT[],
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "GoalMcpGrant_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "GoalMcpTeam_id_ownerId_key" ON "GoalMcpTeam"("id", "ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "GoalMcpMember_teamId_id_key" ON "GoalMcpMember"("teamId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "GoalMcpMember_teamId_issuer_subject_key" ON "GoalMcpMember"("teamId", "issuer", "subject");

-- CreateIndex
CREATE UNIQUE INDEX "GoalMcpGrant_tokenHash_key" ON "GoalMcpGrant"("tokenHash");

-- CreateIndex
CREATE INDEX "GoalMcpGrant_memberId_idx" ON "GoalMcpGrant"("memberId");

-- CreateIndex
CREATE INDEX "Goal_mcpTeamId_mcpAssigneeId_idx" ON "Goal"("mcpTeamId", "mcpAssigneeId");

-- AddForeignKey
ALTER TABLE "Goal" ADD CONSTRAINT "Goal_mcpTeamId_userId_fkey" FOREIGN KEY ("mcpTeamId", "userId") REFERENCES "GoalMcpTeam"("id", "ownerId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Goal" ADD CONSTRAINT "Goal_mcpTeamId_mcpAssigneeId_fkey" FOREIGN KEY ("mcpTeamId", "mcpAssigneeId") REFERENCES "GoalMcpMember"("teamId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GoalMcpTeam" ADD CONSTRAINT "GoalMcpTeam_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GoalMcpMember" ADD CONSTRAINT "GoalMcpMember_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "GoalMcpTeam"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GoalMcpGrant" ADD CONSTRAINT "GoalMcpGrant_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "GoalMcpMember"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Goal" ADD CONSTRAINT "Goal_mcp_assignee_requires_team" CHECK ("mcpAssigneeId" IS NULL OR "mcpTeamId" IS NOT NULL);
