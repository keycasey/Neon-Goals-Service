-- CreateTable
CREATE TABLE "WorkroomProject" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "repositoryId" TEXT,

    CONSTRAINT "WorkroomProject_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkroomTask" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "acceptance" TEXT NOT NULL,
    "issueNumber" INTEGER,
    "state" TEXT NOT NULL DEFAULT 'pending',

    CONSTRAINT "WorkroomTask_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WorkroomProject_ownerId_idx" ON "WorkroomProject"("ownerId");

-- CreateIndex
CREATE INDEX "WorkroomTask_projectId_idx" ON "WorkroomTask"("projectId");

-- AddForeignKey
ALTER TABLE "WorkroomProject" ADD CONSTRAINT "WorkroomProject_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkroomTask" ADD CONSTRAINT "WorkroomTask_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "WorkroomProject"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
