ALTER TABLE "WorkroomDeliveryReceipt"
    ADD COLUMN "wakeOutcome" TEXT,
    ADD COLUMN "wakeProviderStarted" BOOLEAN,
    ADD COLUMN "wakeEndedAt" TIMESTAMP(3);
