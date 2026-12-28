ALTER TABLE "WorkroomAgentGrant" ADD COLUMN "canReadTasks" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "WorkroomTask" ADD COLUMN "revision" UUID NOT NULL DEFAULT gen_random_uuid();

-- Cover existing task writers, including signed advance and issue linking.
CREATE FUNCTION workroom_task_rotate_revision() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW."revision" := gen_random_uuid();
  RETURN NEW;
END;
$$;

CREATE TRIGGER workroom_task_rotate_revision
BEFORE UPDATE ON "WorkroomTask"
FOR EACH ROW EXECUTE FUNCTION workroom_task_rotate_revision();
