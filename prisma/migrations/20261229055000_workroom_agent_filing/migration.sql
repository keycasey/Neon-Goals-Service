ALTER TABLE "WorkroomAgentGrant" ADD COLUMN "canCreateTasks" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "WorkroomTask"
  ADD COLUMN "creatorGrantId" TEXT,
  ADD COLUMN "filingKey" TEXT,
  ADD COLUMN "filedAt" TIMESTAMP(3),
  ADD CONSTRAINT "WorkroomTask_filing_complete" CHECK (num_nonnulls("creatorGrantId", "filingKey", "filedAt") IN (0,3)),
  ADD CONSTRAINT "WorkroomTask_projectId_creatorGrantId_fkey" FOREIGN KEY ("projectId","creatorGrantId")
    REFERENCES "WorkroomAgentGrant"("projectId","id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE UNIQUE INDEX "WorkroomTask_projectId_filingKey_key" ON "WorkroomTask"("projectId","filingKey");
