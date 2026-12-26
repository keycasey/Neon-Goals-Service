# Team read contract v1 (proposal)

- OMB owner projection: proposed `GET /api/v1/me/workers` → `ombWorkersV1`.
- Neon composition: proposed `GET /api/me/team` → `teamV1`, with a trusted asset origin passed to `parseTeamV1`.
- Scope gate: current OMB `GET /api/agents` filters by authenticated actor ID, but includes disabled agents, memberships and token metadata and does not return artwork. It does not establish that a delegated owner credential can read the proposed projection. Require an explicit narrow owner-consented roster-read permission on the new endpoint, with owner isolation proven and worker/board tokens denied. Do not use an admin token, a conversation token, or this existing endpoint as a substitute.
- Only the OMB worker profile service may resolve presentation data. Do not derive it from issuer labels, conversation routing, webhook account IDs, or display-name matching. No alternate Neon mapping store.
- Validate with `bun test src/contracts/team.v1.test.ts`. Export with `bash scripts/generate-team-contract.sh --write <artifact.ts>` and check with `--check` against the same pinned revision. No endpoint, migration, live access, or authorization is implemented here.
