ALTER TABLE "WorkroomDeliveryReceipt"
    ADD COLUMN "wakeRoute" TEXT,
    ADD COLUMN "wakeAttemptedAt" TIMESTAMP(3),
    ADD COLUMN "wakeRunId" TEXT;
