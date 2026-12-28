CREATE TABLE "WorkroomPrivateOwnerPairing" (
  "id" uuid PRIMARY KEY,
  "scope" jsonb NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  "endedAt" timestamptz,
  "ownerRef" text,
  "browserBinding" text,
  "phrase" text,
  "viewId" uuid,
  "launchMessageId" text,
  "prepareInteractionId" text,
  "privateMessageId" text,
  "discordReceipt" text,
  "confirmedAt" timestamptz,
  CONSTRAINT "WorkroomPrivateOwnerPairing_browser" CHECK (
    ("ownerRef" IS NULL AND "browserBinding" IS NULL AND "phrase" IS NULL)
    OR ("ownerRef" IS NOT NULL AND "browserBinding" IS NOT NULL AND "phrase" IS NOT NULL)
  ),
  CONSTRAINT "WorkroomPrivateOwnerPairing_discord" CHECK (
    ("discordReceipt" IS NULL AND "confirmedAt" IS NULL)
    OR ("discordReceipt" IS NOT NULL AND "confirmedAt" IS NOT NULL AND "viewId" IS NOT NULL AND "privateMessageId" IS NOT NULL)
  )
);
CREATE UNIQUE INDEX "WorkroomPrivateOwnerPairing_single_live_window"
  ON "WorkroomPrivateOwnerPairing" ((1)) WHERE "endedAt" IS NULL;

CREATE TABLE "WorkroomPrivateOwnerComparison" (
  "transactionId" uuid PRIMARY KEY REFERENCES "WorkroomPrivateOwnerPairing" ("id"),
  "issuer" text NOT NULL,
  "conversationId" text NOT NULL,
  "salt" text NOT NULL,
  "ownerPin" text NOT NULL,
  "teamPin" text,
  "validUntil" timestamptz NOT NULL,
  UNIQUE ("issuer", "conversationId")
);
