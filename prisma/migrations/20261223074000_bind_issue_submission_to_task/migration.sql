ALTER TABLE "WorkroomIssueSubmission" ADD COLUMN "opaqueRef" TEXT, ADD COLUMN "taskId" TEXT;
CREATE UNIQUE INDEX "WorkroomIssueSubmission_opaqueRef_key" ON "WorkroomIssueSubmission"("opaqueRef");
ALTER TABLE "WorkroomIssueSubmission" ADD CONSTRAINT "WorkroomIssueSubmission_taskId_fkey"
    FOREIGN KEY ("taskId") REFERENCES "WorkroomTask"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
