# Human-readable agent goals

New goals created through Goals MCP, confirmed in-app AI commands, or the
agent-authenticated Goals API save their original title and description as
before. The owner UI can display a separate brief, and the MCP schema and
original details do not change. Human-authored goals are unchanged.

When generation is disabled, pending, or unavailable, the UI displays a bounded
excerpt. The owner can save or reset a display-only override. A source edit
queues a fresh brief; old jobs cannot replace a newer revision, and generation
never changes a goal's update timestamp, requirements, status, or override.

## Activation

**Off by default.** For an approved first activation, the release operator may
set the repository variable `NEON_GOAL_BRIEF_ROLLOUT` to `activate` for an
eligible main-branch deploy. No additional deployment trigger is installed.
Unset or `unchanged` leaves the saved settings alone. Set `disable` for a
guarded deployment that stops paid generation without changing goals or
saved briefs. Clear the rollout variable after the verified deploy.

The deploy requires the existing `OPENAI_API_KEY` and atomically saves the
flag and a canonical UTC millisecond cutoff after stopping the old listener.
Only agent-created goals strictly newer than that cutoff are eligible, even
if older goals are later edited. Routine deploys and activation retries keep
the original cutoff. Missing or invalid cutoff prevents provider calls.

This sends the goal title and up to 6,000 characters of description to OpenAI
(no goal IDs, account records, tools, attachments, or chat history). Basic redaction
removes common sensitive values; it is not a guarantee against sensitive input.
The worker processes up to three pending briefs at a time. A failed generation
leaves the excerpt available until the next source edit. Disable the flag to
stop model calls without changing any goal or saved brief.

The startup probe always runs with generation disabled. The serving cutover
and config update run under the existing deployment lock and recovery hold
gate. A failed activation health check disables generation on disk and
attempts to restart the same revision with AI off; the deployment still
reports failure. If health or shutdown cannot be verified, the release
operator must reconcile the serving process before retrying. Do not invoke
the writer outside that control path. Disabling preserves the cutoff; a
subsequent enable requires review of records created while disabled.

Verify the serving process (not the probe) logs the expected effective
cutoff and responds on the live health and OAuth metadata endpoints. The
startup log does not contain goal text or provider credentials. Then verify
one sanitized new agent-created goal in both UI and MCP.

Existing rows are not inferred to be agent-authored or backfilled by this
change. If a backfill is approved, identify them from authoritative creation
receipts and validate ownership and source before queueing. Do not guess from
wording or title length.

## Verification

`bun run verify` checks the TypeScript service. Replay Prisma migrations on a
disposable Postgres database; verify no schema drift. Point
`GOAL_BRIEF_TEST_DATABASE_URL` only at that disposable migrated database and run
`bun test src/modules/goals/goal-brief.integration.test.ts` for persistence,
stale-job fencing, fallback, owner isolation, and unchanged MCP source text.
The integration test stubs the model; it makes no external requests.
