-- AlterTable
ALTER TABLE "WorkroomTask" ADD COLUMN     "points" INTEGER;

-- CreateTable
CREATE TABLE "WorkroomWorkerLink" (
    "ownerId" TEXT NOT NULL,
    "workerId" TEXT NOT NULL,
    "issuer" TEXT NOT NULL,
    "subject" TEXT NOT NULL,

    CONSTRAINT "WorkroomWorkerLink_pkey" PRIMARY KEY ("ownerId","workerId")
);

-- CreateIndex
CREATE UNIQUE INDEX "WorkroomWorkerLink_ownerId_issuer_subject_key" ON "WorkroomWorkerLink"("ownerId", "issuer", "subject");

-- AddForeignKey
ALTER TABLE "WorkroomWorkerLink" ADD CONSTRAINT "WorkroomWorkerLink_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "WorkroomTask" ADD CONSTRAINT "WorkroomTask_positive_points" CHECK (points > 0);

-- Both assignment commands lock the owner first. VOLATILE gets a fresh
-- READ COMMITTED snapshot after a competing allocation releases that lock.
CREATE FUNCTION workroom_allocation_fits(o text, worker text, cost int, task text)
RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  mapped text;
  used_points bigint;
  unknown_count bigint;
BEGIN
  IF task IS NOT NULL THEN
    SELECT l."workerId" INTO mapped FROM "WorkroomAgentGrant" g
      JOIN "WorkroomProject" p ON p.id = g."projectId"
      JOIN "WorkroomWorkerLink" l ON l."ownerId" = p."ownerId"
        AND l.issuer = g.issuer AND l.subject = g.subject
      WHERE g.id = worker AND p."ownerId" = o;
    IF mapped IS NULL THEN
      -- Only legacy, unestimated project-only installations lack a roster.
      RETURN cost IS NULL
        AND NOT EXISTS (SELECT 1 FROM "WorkroomWorkerLink" WHERE "ownerId" = o)
        AND NOT EXISTS (SELECT 1 FROM "WorkroomCapacity" WHERE "userId" = o)
        AND NOT EXISTS (SELECT 1 FROM "DecisionWorkItem" i JOIN "Goal" g ON g.id = i."goalId" WHERE g."userId" = o);
    END IF;
    worker := mapped;
  END IF;
  IF cost IS NULL OR cost < 0 THEN RETURN false; END IF;
  SELECT coalesce(sum(t.points),0), count(*) FILTER (WHERE t.points IS NULL)
    INTO used_points, unknown_count
    FROM "WorkroomTask" t JOIN "WorkroomProject" p ON p.id = t."projectId"
    JOIN "WorkroomAgentGrant" g ON g.id = t."assigneeGrantId"
    JOIN "WorkroomWorkerLink" l ON l."ownerId" = p."ownerId" AND l.issuer = g.issuer AND l.subject = g.subject
    WHERE p."ownerId" = o AND l."workerId" = worker AND t.state <> 'completed' AND t.id IS DISTINCT FROM task;
  RETURN unknown_count = 0 AND used_points + cost + (
    SELECT coalesce(sum(i.points),0) FROM "DecisionWorkItem" i JOIN "Goal" g ON g.id = i."goalId"
    WHERE g."userId" = o AND i."assignedWorkerId" = worker AND i.status <> 'completed'
  ) <= coalesce((SELECT "capacityPoints" FROM "WorkroomCapacity" WHERE "userId" = o AND "workerId" = worker),20);
END;
$$;
