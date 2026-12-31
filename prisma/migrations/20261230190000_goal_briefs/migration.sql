ALTER TABLE "Goal"
  ADD COLUMN "agentCreated" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "briefPending" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "briefSourceVersion" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "generatedBrief" JSONB,
  ADD COLUMN "briefOverride" JSONB;

CREATE INDEX "Goal_briefPending_id_idx" ON "Goal"("briefPending", "id");

-- Invalidate in the same transaction, regardless of which API updates the source.
-- An owner's override is deliberately independent of source and generation.
CREATE FUNCTION invalidate_goal_brief() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."agentCreated" AND
      (NEW."title" IS DISTINCT FROM OLD."title" OR NEW."description" IS DISTINCT FROM OLD."description") THEN
    NEW."briefPending" := true;
    NEW."briefSourceVersion" := OLD."briefSourceVersion" + 1;
    NEW."generatedBrief" := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER invalidate_goal_brief BEFORE UPDATE OF "title", "description" ON "Goal"
FOR EACH ROW EXECUTE FUNCTION invalidate_goal_brief();
