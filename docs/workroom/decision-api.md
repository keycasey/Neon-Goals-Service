# Owner decision API (v1)

Wire types: [decision.contract.ts](../../src/modules/decisions/decision.contract.ts).
Fixture: [decision-fixtures.ts](decision-fixtures.ts).

JWT owner routes (existing API prefix):
- GET /api/decision-requests?goalId=... — list newest first; omit goalId for all owner requests.
- GET /api/decision-requests/:id — get one.
- POST /api/decision-requests/:id/answer — submit `{ version, optionId, idempotencyKey }`; returns the updated request (HTTP 200).

Only pending requests offer actions. Resubmission with the original version, option and
key succeeds without additional effects; stale or incompatible submissions return 409.
Malformed input or an unknown option returns 400; missing and foreign IDs both return 404.
Affected work status is current, including on replay. A decision removes only its own
hold; a work item with another pending decision stays blocked. Answering does not complete
work or modify Goal or Todo completion. A replacement has a new ID and the same work links;
the old request exposes supersededById and cannot be answered.

Creation and supersession are server-side producer operations, not browser or shared
worker-key endpoints. Requester metadata is a presentation snapshot from the trusted
producer, not an authorization mechanism. The worker outbox is written in the answer
transaction, keyed by request ID; no live dispatcher or identity integration is included.

## Local verification

Use a disposable PostgreSQL database named `neon_decision_test` on loopback.
Apply migrations with `DATABASE_URL` set to that database, then pass the same URL as
`DECISION_TEST_DATABASE_URL` to `bun test src/modules/decisions/decisions.integration.test.ts`.
Run the HTTP test in its own Bun process: the default suite mocks Express globally.
Without the opt-in URL the database test is skipped.
