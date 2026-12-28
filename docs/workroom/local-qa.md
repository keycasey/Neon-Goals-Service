# Local Workroom QA

The disposable QA API listens at `http://127.0.0.1:3001/api`. Use the UI at
`http://127.0.0.1:5279` with that API base and sign in through the regular
email/password form as `neon-qa-owner@example.test` (not the demo button).
The separate isolation account is `neon-qa-other@example.test`.
Both use the generated `NEON_QA_PASSWORD` in the mode-0600 local file
`~/.local/state/neon-decisions-qa/env`. Keep it out of chat and commits.
Only loopback is exposed. This is not a live environment.

- Goal: `launch-a-website`; pending decision: `website-homepage`.
- Answer: `editorial` or `minimal`; linked work: `design-homepage` and
  `build-homepage`. The obsolete request is `website-homepage-obsolete`.
- Expected initial capacity: design 8/16; build 10/20. Completed and
  unassigned points do not count. The peer wait remains blocked after answering.
- `GET /api/workroom/board` returns one row per item, owner-scoped. Decision
  IDs include history; effective status considers pending holds only.
  Worker labels come from owner-scoped requester snapshots when available;
  otherwise the opaque assignment ID is shown. This is not a roster API.

Reset the fixture **only when nobody is testing it** (resets its decision,
items and outbox, not the database or other accounts):

```sh
cd ~/Development/Neon-Goals-Service-decisions
set -a; . ~/.local/state/neon-decisions-qa/env; set +a
mise x bun@1.3.9 -- bun scripts/seed-workroom-qa.ts
```

To run the HTTP smoke test, load the same environment and use
`mise x bun@1.3.9 -- bun scripts/verify-workroom-qa.ts`; it answers the
seeded request, so reset before and after. Database container: `neon-board-qa-db`.
Service logs: `~/.local/state/neon-decisions-qa/service.log`.
