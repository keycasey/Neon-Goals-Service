ALTER TABLE "WorkroomAgentGrant" ADD COLUMN "discordConversationId" TEXT;
ALTER TABLE "WorkroomAgentGrant" ADD CONSTRAINT "WorkroomAgentGrant_discordConversationId_format"
    CHECK ("discordConversationId" ~ '^[0-9]{17,20}$');
CREATE UNIQUE INDEX "WorkroomAgentGrant_issuer_discordConversationId_key"
    ON "WorkroomAgentGrant"("issuer", "discordConversationId");
