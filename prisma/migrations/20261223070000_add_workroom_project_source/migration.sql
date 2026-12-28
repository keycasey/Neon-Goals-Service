ALTER TABLE "WorkroomProject" ADD COLUMN "sourceUrl" TEXT;
CREATE UNIQUE INDEX "WorkroomProject_ownerId_sourceUrl_key" ON "WorkroomProject"("ownerId", "sourceUrl");
