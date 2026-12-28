ALTER TABLE "DecisionWorkItem" ADD COLUMN "points" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "assignedWorkerId" TEXT,
ADD CONSTRAINT "DecisionWorkItem_points_nonnegative" CHECK ("points" >= 0);

CREATE TABLE "WorkroomCapacity" (
  "userId" TEXT NOT NULL,
  "workerId" TEXT NOT NULL,
  "capacityPoints" INTEGER NOT NULL DEFAULT 20 CHECK ("capacityPoints" > 0),
  CONSTRAINT "WorkroomCapacity_pkey" PRIMARY KEY ("userId", "workerId"),
  CONSTRAINT "WorkroomCapacity_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
