CREATE TABLE "WorkroomIssueSubmission" (
    "repositoryId" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "issueNumber" INTEGER,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WorkroomIssueSubmission_pkey" PRIMARY KEY ("repositoryId", "dedupeKey")
);
