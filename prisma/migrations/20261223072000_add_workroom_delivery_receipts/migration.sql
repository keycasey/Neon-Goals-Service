CREATE TABLE "WorkroomDeliveryReceipt" (
    "claimKey" TEXT NOT NULL,
    "opaqueRef" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "repositoryId" TEXT NOT NULL,
    "issueNumber" INTEGER NOT NULL,
    "ombInstance" TEXT NOT NULL,
    "boardId" TEXT NOT NULL,
    "publisherId" TEXT NOT NULL,
    "assigneeId" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "ombThreadId" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WorkroomDeliveryReceipt_pkey" PRIMARY KEY ("claimKey")
);
CREATE UNIQUE INDEX "WorkroomDeliveryReceipt_opaqueRef_key" ON "WorkroomDeliveryReceipt"("opaqueRef");
ALTER TABLE "WorkroomDeliveryReceipt" ADD CONSTRAINT "WorkroomDeliveryReceipt_taskId_fkey"
    FOREIGN KEY ("taskId") REFERENCES "WorkroomTask"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
