-- Existing transfers can only be confirmed if their revision is still current.
ALTER TABLE "WorkroomTask" ADD COLUMN "assignmentRevision" UUID;

CREATE OR REPLACE FUNCTION workroom_task_rotate_revision() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.revision := gen_random_uuid();
  IF NEW."assigneeGrantId" IS DISTINCT FROM OLD."assigneeGrantId" THEN
    NEW."assignmentRevision" := NEW.revision;
  ELSE
    NEW."assignmentRevision" := COALESCE(OLD."assignmentRevision", OLD.revision);
  END IF;
  RETURN NEW;
END;
$$;
