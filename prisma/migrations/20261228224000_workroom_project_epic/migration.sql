-- AlterTable
ALTER TABLE "WorkroomTask" ADD COLUMN     "epicId" TEXT;

-- CreateTable
CREATE TABLE "WorkroomEpic" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "criteria" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WorkroomEpic_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WorkroomEpic_projectId_id_key" ON "WorkroomEpic"("projectId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "WorkroomEpic_projectId_key_key" ON "WorkroomEpic"("projectId", "key");

-- AddForeignKey
ALTER TABLE "WorkroomEpic" ADD CONSTRAINT "WorkroomEpic_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "WorkroomProject"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkroomTask" ADD CONSTRAINT "WorkroomTask_projectId_epicId_fkey" FOREIGN KEY ("projectId", "epicId") REFERENCES "WorkroomEpic"("projectId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;
