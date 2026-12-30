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

**Off by default.** On the authorized backend, set `GOAL_BRIEF_AI_ENABLED=true`,
the existing `OPENAI_API_KEY`, and `GOAL_BRIEF_AI_CREATED_AFTER` to the UTC
activation timestamp (canonical ISO 8601 with milliseconds, e.g.
`2026-12-30T20:00:00.000Z`). Missing or invalid cutoff prevents calls. Only
goals created strictly after the cutoff are eligible, even after a source edit.
Keep the cutoff fixed on routine restarts.
This sends the goal title and up to 6,000 characters of description to OpenAI
(no goal IDs, account records, tools, attachments, or chat history). Basic redaction
removes common sensitive values; it is not a guarantee against sensitive input.
The worker processes up to three pending briefs at a time. A failed generation
leaves the excerpt available until the next source edit. Disable the flag to
stop model calls without changing any goal or saved brief.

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
