-- AlterTable
ALTER TABLE "WorkroomAgentGrant" ADD COLUMN     "canHandoffOwnTasks" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "WorkroomHandoff" (
    "revision" UUID NOT NULL,
    "taskId" TEXT NOT NULL,
    "fromGrantId" TEXT NOT NULL,
    "toGrantId" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "pickedUpAt" TIMESTAMP(3),

    CONSTRAINT "WorkroomHandoff_pkey" PRIMARY KEY ("revision")
);

-- CreateIndex
CREATE INDEX "WorkroomHandoff_taskId_idx" ON "WorkroomHandoff"("taskId");

-- AddForeignKey
ALTER TABLE "WorkroomHandoff" ADD CONSTRAINT "WorkroomHandoff_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "WorkroomTask"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
