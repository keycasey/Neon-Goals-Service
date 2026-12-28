ALTER TABLE "WorkroomAgentGrant"
  ADD COLUMN "ownerClaimExpiresAt" TIMESTAMP(3),
  ADD COLUMN "ownerClaimVersion" UUID;
ALTER TABLE "WorkroomAgentGrant" ADD CONSTRAINT "WorkroomAgentGrant_owner_claim_review"
  CHECK ("ownerClaimExpiresAt" IS NULL OR
    ("ownerClaimVersion" IS NOT NULL AND "ownerClaimExpiresAt" <= "expiresAt"));
