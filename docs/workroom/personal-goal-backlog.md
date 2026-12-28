# Personal Goals Backlog (Service)

An existing goal moves into or out of Backlog through its owner's normal
`PATCH /api/goals/:id` with `{"status":"backlog"}` or `{"status":"active"}`.
`GET /api/goals?status=backlog` filters to that owner's Backlog goals;
detail and unfiltered reads report the stored status. The status is explicit.
The patch changes no tasks, progress, ownership, team sharing, or Wishlist
entries. Existing create inputs, the Active default, and MCP write inputs
are unchanged.

Neither transition enqueues work or starts a worker. While in Backlog, an
item goal is excluded from the existing Active-only daily refresh; pending
scrape jobs are not prepared or claimed. Moving to Active makes the goal
eligible for the existing Active schedule and existing pending jobs again.
A status change does not cancel already-running jobs.

For local replay, migrate a fresh disposable database named
`neon_backlog_22_<14-digit UTC timestamp>` on the isolated
`127.0.0.1:32772` PostgreSQL instance. Build the Service, then set
`BACKLOG_TEST_DATABASE_URL` to that database and run
`node scripts/verify-goal-backlog.cjs`. The harness starts a loopback API
with synthetic principals and does not use external providers.
