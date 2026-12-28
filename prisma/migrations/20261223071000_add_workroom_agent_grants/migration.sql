CREATE TABLE "WorkroomAgentGrant" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "issuer" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "canUpdateTasks" BOOLEAN NOT NULL DEFAULT false,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    CONSTRAINT "WorkroomAgentGrant_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "WorkroomAgentGrant_projectId_issuer_subject_key"
    ON "WorkroomAgentGrant"("projectId", "issuer", "subject");
ALTER TABLE "WorkroomAgentGrant" ADD CONSTRAINT "WorkroomAgentGrant_projectId_fkey"
    FOREIGN KEY ("projectId") REFERENCES "WorkroomProject"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
