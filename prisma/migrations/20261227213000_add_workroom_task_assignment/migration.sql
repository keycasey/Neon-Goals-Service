ALTER TABLE "WorkroomAgentGrant"
    ADD COLUMN "canAssignTasks" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "canBeAssignedTasks" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "WorkroomTask" ADD COLUMN "assigneeGrantId" TEXT;

CREATE UNIQUE INDEX "WorkroomAgentGrant_projectId_id_key" ON "WorkroomAgentGrant"("projectId", "id");
ALTER TABLE "WorkroomTask" ADD CONSTRAINT "WorkroomTask_projectId_assigneeGrantId_fkey"
    FOREIGN KEY ("projectId", "assigneeGrantId")
    REFERENCES "WorkroomAgentGrant"("projectId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;
