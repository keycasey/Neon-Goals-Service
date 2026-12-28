# Connected board assignments (internal only)

DecisionWorkItem belongs to the owner through Goal. This is not WorkroomTask
from the project publisher branch. GoalMcpMember IDs, decision worker IDs,
and OMB principals are not interchangeable.

Board items include assignmentVersion (initially 0). assignWorkroomItem
requires an authenticated owner ID, an item ID, the version observed, and a
worker ID or null to release. The host supplies a transaction-aware membership
check. Capacity rows and historical requesters do not confer membership.
Do not mount until a trusted roster and appropriate caller authorization exist.
No HTTP write, MCP permission or lease is added here.

Every allocation through this command takes the owner lock before computing
unfinished points across goals. Completed work is excluded; blocked items
count. Default capacity is 20. Future writers changing points, capacity or
reopening items must use the same serialization and enforce the invariant.
Assignment versions protect handoffs only, not general content edits.
Null means no change; refresh rather than automatically replaying.

Test on migrated disposable PostgreSQL via WORKROOM_ASSIGNMENT_TEST_URL
(postgresql://postgres@127.0.0.1:PORT/wr_assign_test_74), then bun test
src/modules/decisions/workroom-assignment.integration.test.ts.

## Team assignment (internal only)

assignTeamWorkroomItem takes a trusted host capability separate from item input.
The host must pin the admitted run, independent Workroom assignment permission,
authenticated team grant ID, and an unambiguous current mapping from each
stable worker ID to issuer, subject and enrollment version. Never reuse a
worker ID for a replacement principal. The current callback must check this
binding at entry and around the write. The tests simulate this host, not live
Discord enrollment. No HTTP or MCP handler accepts this object.

Within the owner transaction, check the database grant and member, current role,
team sharing and parent Goal assignment. Workers may claim unassigned items for
themselves and release their own items, only under unassigned or own Goals.
Orchestrators can hand off within the team, but not to someone who lacks access
to the parent Goal. Releases also check authorization. Revocation, stale links,
unsharing and a lost run deny the operation. Run team-workroom-assignment.integration.test.ts
with the same disposable database environment as the owner test.

### Shared accounting candidate (local, not deployed)

A successful team allocation records its verified target roster link in the same
transaction. The owner-scoped worker ID and issuer/subject pair are each unique.
Conflicts are denied, never rebound. Capacity checks include existing project
tasks for that principal, even before the first link is committed. A denial,
lost run or version race rolls back the link and the assignment together.
The link is historical attribution, not membership or a grant. Recheck the
current enrollment, host, project and operation at every permission boundary.
Read confirmation, roster display and revocation never authorize allocation.
No provisioning endpoint or background backfill is added. A project-first
assignment without a trusted mapping still needs a roster source. Unknown
unfinished estimates for a mapped recipient block new capacity allocations.
Do not enable a live writer based on a local fixture host.

Regression: workroom-roster-binding.postgres.test.ts plus
workroom-allocation.postgres.test.ts on the disposable database described above.
