-- Keep the reviewed conversation on historical owner read links; the active
-- binding is still cleared by unlink. Legacy grant issuance remains one-shot.
ALTER TABLE "WorkroomAgentGrant" ADD COLUMN "ownerReadConversationId" TEXT;
UPDATE "WorkroomAgentGrant"
SET "ownerReadConversationId" = "discordConversationId"
WHERE "discordConversationId" IS NOT NULL AND "canReadTasks" AND NOT "canClaimTasks"
  AND NOT "canUpdateTasks" AND NOT "canAssignTasks" AND NOT "canBeAssignedTasks";
CREATE UNIQUE INDEX "WorkroomAgentGrant_active_project_principal_key"
ON "WorkroomAgentGrant" ("projectId", "issuer", "subject") WHERE "revokedAt" IS NULL;
CREATE UNIQUE INDEX "WorkroomAgentGrant_legacy_project_principal_key"
ON "WorkroomAgentGrant" ("projectId", "issuer", "subject") WHERE "ownerReadConversationId" IS NULL;
CREATE INDEX "WorkroomAgentGrant_owner_read_history_idx"
ON "WorkroomAgentGrant" ("issuer", "ownerReadConversationId");
DROP INDEX "WorkroomAgentGrant_projectId_issuer_subject_key";

-- Old Service binaries omit ownerReadConversationId. Retain their historical
-- one-shot check at the database boundary during a cutover or rollback.
CREATE FUNCTION workroom_legacy_grant_one_shot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."ownerReadConversationId" IS NULL THEN
    PERFORM 1 FROM "WorkroomProject" p WHERE p.id=NEW."projectId" FOR UPDATE;
    IF EXISTS (SELECT 1 FROM "WorkroomAgentGrant" g
      WHERE g."projectId"=NEW."projectId" AND g.issuer=NEW.issuer AND g.subject=NEW.subject) THEN
      RAISE unique_violation USING MESSAGE='A grant record already exists',
        CONSTRAINT='WorkroomAgentGrant_legacy_project_principal_key';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER workroom_legacy_grant_one_shot
BEFORE INSERT ON "WorkroomAgentGrant" FOR EACH ROW EXECUTE FUNCTION workroom_legacy_grant_one_shot();
