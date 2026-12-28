-- CreateEnum
CREATE TYPE "DecisionRequestStatus" AS ENUM ('pending', 'answered', 'superseded');

-- CreateEnum
CREATE TYPE "DecisionWorkStatus" AS ENUM ('ready', 'in_progress', 'completed');

-- CreateTable
CREATE TABLE "DecisionRequest" (
    "id" TEXT NOT NULL,
    "goalId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" "DecisionRequestStatus" NOT NULL DEFAULT 'pending',
    "workerId" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "portraitUrl" TEXT,
    "prompt" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "options" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "answeredAt" TIMESTAMP(3),
    "answerOptionId" TEXT,
    "answerKey" TEXT,
    "supersededById" TEXT,

    CONSTRAINT "DecisionRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DecisionWorkItem" (
    "id" TEXT NOT NULL,
    "goalId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "status" "DecisionWorkStatus" NOT NULL DEFAULT 'ready',

    CONSTRAINT "DecisionWorkItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DecisionWorkLink" (
    "requestId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,

    CONSTRAINT "DecisionWorkLink_pkey" PRIMARY KEY ("requestId","itemId")
);

-- CreateTable
CREATE TABLE "DecisionNotification" (
    "requestId" TEXT NOT NULL,
    "workerId" TEXT NOT NULL,
    "optionId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deliveredAt" TIMESTAMP(3),

    CONSTRAINT "DecisionNotification_pkey" PRIMARY KEY ("requestId")
);

-- CreateIndex
CREATE UNIQUE INDEX "DecisionRequest_supersededById_key" ON "DecisionRequest"("supersededById");

-- CreateIndex
CREATE INDEX "DecisionRequest_userId_createdAt_idx" ON "DecisionRequest"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "DecisionRequest_goalId_idx" ON "DecisionRequest"("goalId");

-- CreateIndex
CREATE INDEX "DecisionWorkItem_goalId_idx" ON "DecisionWorkItem"("goalId");

-- CreateIndex
CREATE INDEX "DecisionWorkLink_itemId_idx" ON "DecisionWorkLink"("itemId");

-- CreateIndex
CREATE INDEX "DecisionNotification_workerId_deliveredAt_createdAt_idx" ON "DecisionNotification"("workerId", "deliveredAt", "createdAt");

-- AddForeignKey
ALTER TABLE "DecisionRequest" ADD CONSTRAINT "DecisionRequest_goalId_fkey" FOREIGN KEY ("goalId") REFERENCES "Goal"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DecisionRequest" ADD CONSTRAINT "DecisionRequest_supersededById_fkey" FOREIGN KEY ("supersededById") REFERENCES "DecisionRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DecisionWorkItem" ADD CONSTRAINT "DecisionWorkItem_goalId_fkey" FOREIGN KEY ("goalId") REFERENCES "Goal"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DecisionWorkLink" ADD CONSTRAINT "DecisionWorkLink_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "DecisionRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DecisionWorkLink" ADD CONSTRAINT "DecisionWorkLink_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "DecisionWorkItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DecisionNotification" ADD CONSTRAINT "DecisionNotification_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "DecisionRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;
