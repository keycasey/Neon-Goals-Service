# Team-scoped Neon Goals MCP

The connector uses **stateless Streamable HTTP**, `POST /api/mcp`, with
`Authorization: Bearer <Neon team grant>`. Configure the connector with the
exact Neon base URL plus `/api/mcp` and a secret-backed header. This is not
OAuth for agents; do not use the owner's personal OAuth, a Discord token,
an OMB board token, or the Workroom task-write assertion. The client must
support MCP streamable HTTP with custom headers (JSON and SSE responses).
Enable `MCP_ENABLED=true` and `MCP_TEAM_GRANTS_ENABLED=true` on the intended
server. Existing personal MCP/OAuth switches are independent.

## Enrollment boundary

A trusted provisioner must verify the Neon owner's authorization and bind the
existing enrolled **issuer + subject** to a `GoalMcpMember` on one
`GoalMcpTeam`, for that owner. Use the enrolled principal, not display names,
conversation labels, or avatar IDs. The role is set on that membership
server-side. This slice does not provide a production enrollment or token
issuance API; the roster proposal alone does not grant MCP permissions.

Issue a separate, expiring, revocable `GoalMcpGrant` per connector, with only
`goals:read` or `goals:write` (write includes read). The credential is
`ngteam_` followed by 32 random bytes encoded as unpadded base64url.
Persist only its SHA-256 hex digest, member ID, scopes, and expiration.
Transfer the credential via the connector's secret facility, never chat.
Revoking the member rejects all its grants on the next request.
The client never submits a role, team ID, or owner ID to goal tools.

Existing personal goals remain unshared until individually approved;
there is no backfill. Creating from the team connector creates an unassigned
goal in the connector's team. Personal connections retain owner-based access.

## Internal goal sharing

`createTeamGoalSharing(db, verifyOwnerAuthorization).apply(proof)` in
`src/modules/mcp/team-goal-sharing.ts` is internal only: no route, MCP tool, CLI
or live verifier is installed. The adapter must independently verify owner
consent for the exact action (`share` or `unshare`), owner, team, goal, the
goal's current `mcpSharingVersion` and `updatedAt`, and the approval deadline.
Do not return these fields straight from caller input. Take the snapshot from
the owned goal row, not from a team agent's MCP result.

Share moves one existing personal goal into one existing team owned by the
same owner, unassigned. Unshare requires that exact current team and clears
the team and assignment atomically. It leaves tasks, hierarchy, and all
other goals untouched. The next team request, including mutation replay,
cannot access the unshared goal; personal owner access is unchanged.
No direct team transfers: unshare first, then use fresh approval to share.
A stale, expired, unauthorized, or conflicting change returns `false`; a
successful change returns `true` and advances the version. Re-read before
new approval. For uncertain database errors, reconcile from the current row
rather than replaying blindly.

## Discovery and behavior

- `get_team_goal_context` returns the member ID, team ID, and server-assigned role.
- `list_goals` and `get_goal` return only visible goals; a hidden parent or child
  isn't disclosed. Team reads also include nullable `assignedMemberId`.
  Use `list_goals` with `{"status":"backlog"}` for deferred goals within
  that same scope. This is a read filter only: moving a goal into Backlog
  remains an owner API operation. The filter does not assign or start work.
- Goal edits, status changes, task adds/edits/removal, and parent linking use
  the same team boundary. A worker can read all Goals in that team but edit assigned-to-self and
  unassigned goals only; an orchestrator can see and edit any goal in that team.
- `assign_goal`: workers may claim for themselves or release their own assignment.
  Orchestrators may assign to any active member of that team or clear assignment.
  Use the member ID (not the subject or roster display name); authorized provisioning
  must supply any destination IDs an orchestrator does not already have.
- Reuse the same `clientRequestId` for retries. Team retries are member-scoped and
  re-check current visibility before returning a result. Team grants cannot access
  personal todos or wishlist.
- Only opaque test fixtures were provisioned for local verification. No live
  connector, agent secrets, or production memberships are changed here.

## Local verification

Use a newly created disposable loopback PostgreSQL database named
`neon_team_mcp_test`, not the shared Workroom QA database. Run migration deploy,
schema drift check, and build using the repository guide. Then run:

```sh
TEAM_MCP_TEST_DATABASE_URL="$DATABASE_URL" node scripts/verify-team-goal-mcp.cjs
```

The harness runs the real MCP controller, SDK, guard and application services
on an ephemeral loopback listener and writes randomly named synthetic fixtures
only to the isolated database.

### Internal provisioning interface

`createTeamGrantProvisioner(db, adapters)` in
`src/modules/mcp/team-grant-provisioner.ts` is internal-only. It is not wired
to a controller, MCP tool, CLI, or production identity or secret provider.

- `issue(proof)`: a trusted adapter verifies an independent, unexpired Neon
  owner approval bound to the action, owner, team, exact issuer/subject, scope
  and lifetime. An independent enrollment adapter must return exactly one
  active, verified match (no display name, roster, client role or fallback).
  The membership must already exist under that owner and team, and its stored
  role is authoritative. Nothing creates memberships or shares personal goals.
- One scope per grant: `goals:read` or `goals:write`, with a 1-second to 7-day
  requested lifetime, capped at the enrollment expiration if present. The
  approval must remain valid until activation; it is not the grant lifetime.
- Only the private `putSecret(destination, token)` adapter gets plaintext.
  Route and store it by the supplied exact binding and unique grant ID; do not
  log adapter inputs. Persist the digest in an initially expired grant and
  activate only after an acknowledged sink write. Return non-secret grant
  metadata. A sink failure leaves an unusable grant; an uncertain activation
  reports a safe grant ID for reconciliation/revocation, not automatic retry.
- `revoke(proof)` verifies approval bound to the grant ID, owner and team.
  It returns whether a row was newly revoked; losing enrollment does not
  prevent revocation. Upstream enrollment revocations must be reconciled to
  local membership revocation by the trusted integration: MCP checks the local
  grant/membership on every request, not the upstream enrollment service.
- The future integration owns verification, replay controls, secret routing,
  and upstream revocation reconciliation. Do not bind request data directly to
  either verifier's return values.

Provisioning verification (distinct from the earlier MCP harness): migrate a
new disposable `neon_team_grant_provision_test` database at
`127.0.0.1:32772`, build, then run
`TEAM_GRANT_TEST_DATABASE_URL="$DATABASE_URL" node scripts/verify-team-grant-provisioner.cjs`.

### Internal membership lifecycle

The same helper exposes `enrollMember(proof)` and `revokeMember(proof)`.
These operate only on an existing team under the verified owner. Enrollment
requires exactly one active, independently verified issuer/subject match.
Role defaults to Worker; only explicit Orchestrator authority carried in the
verified owner approval can set that role. Active membership roles are not
silently replaced. To change a role, revoke and obtain a new enrollment approval.

Approval binds the action, owner, team, issuer, subject and expected enrollment
version, plus any explicit role for enrollment. Use `expectedVersion: null`
only for initial enrollment; re-enrollment requires the current revoked version.
For revocation the approval must name the current active version; upstream
enrollment need not remain active. Re-enrollment retains the member ID, identity
and goal assignments. It does not share any personal goals or issue a grant.

Revocation advances the stored version. MCP rejects grants from earlier
versions even after the member is re-enrolled; a grant in flight cannot activate
across that version change. On migration, existing active memberships and
grants start at version zero; previously revoked memberships start at one,
so their old grants stay invalid. A new issue approval and secret delivery are
needed for renewed access. The isolated provisioning harness also verifies
this lifecycle and role checks through the actual MCP Service. No production
membership writer, verifier, CLI, or HTTP/MCP exposure is installed here.

### Owner access summary (local)

GET /team-access uses the signed-in user's JWT, not personal OAuth or an agent
grant. The response is private and not cacheable. It counts teams owned by
the caller, active memberships across those teams, orchestrators among those
memberships, and explicitly shared goals. withReadGrant and withWriteGrant
count memberships with each exact scope (once per scope), excluding expired,
revoked and old-version grants. Write grants also permit reads; these counts
overlap and must not be added. teamToolsEnabled reflects Service flags only.

Zero teams means no Neon team record, not a verified empty OMB roster.
Neither grants nor flags establish delivery, Discord connectivity or consent
in progress. No roster identities or credentials are returned. This endpoint
cannot enroll members, approve access, or change sharing.

### Read-only enrollment preview (local, not an approval)

Use previewTeamEnrollment with the authenticated owner, a team they own and
a trusted CandidateLookup. pinnedConversationLookup checks a previously
authorized owner/team list against the broker. The broker alone does not
establish ownership. GET /team-access/preview is owner JWT only, private and non-cacheable.
It enumerates the caller’s teams server-side. Each result has teamId and
either status unavailable or status ready with agents (possibly empty).
No production list source is installed. Without the optional TEAM_CANDIDATES
provider every owned team reports unavailable. The local browser rehearsal
injects a test provider backed by a disposable OMB broker. Connected Apps
loads this snapshot on demand and discards it on collapse or summary refresh.
Never accept these bindings from the browser, model, or personal OAuth.

Missing, expired, replaced or ambiguous links mean unavailable, not an empty
roster. The preview returns conversation IDs for the approved list only, no
principal IDs or grants. Names and art still require an approved source.
For each conversation, show retained assignments separately: worker access
would cover these plus unassigned shared goals; orchestrator access would
cover every shared goal on that team. Counts are a snapshot, not a promise
of access. Revoked memberships retain assignments but cannot use old grants.
Preview does not enroll or issue anything. A future confirmation must verify
fresh identity, owner authority, role and expected version independently.

### Optional presentation names

The pinned lookup accepts a snapshot of approved webhook profiles from the
trusted integration. A single current match on owner, team, issuer, subject
and conversation may supply displayName. Missing, ambiguous, expired or
unsupported labels leave the ID visible. A name pool is not a binding.
Names never determine membership or roles. Do not use a broker-supplied
nickname, chat text or a client field. No live profile source or artwork is
installed. The local test uses a synthetic name binding, not an assignment.

### Local enrollment confirmation (off by default)

The browser rehearsal explicitly injects EnrollmentReviews and TEAM_CANDIDATES.
Neither provider is registered in the default module. Without both, POST
/team-access/enroll is unavailable and the UI offers no enrollment action.
The owner JWT is required, and Demo accounts cannot obtain or confirm reviews.
A review ID is opaque, scoped to the authenticated owner, consumed once, and
expires within two minutes or earlier with the candidate. The bounded in-memory
store is for one process: restart discards reviews. It is not a live rollout.

POST accepts only reviewId, role (worker or orchestrator), and confirm:true.
The owner chooses worker by default or explicitly stars the agent. Confirmation
checks the identity, enrollment version and displayed impact again before using
the existing membership writer. Counts are a snapshot, not locks. Changed or
expired reviews require a fresh preview. On uncertain results, refresh membership
instead of replaying. Rejoining keeps assignments. No grant is issued and no
goal is shared. Production still requires trusted owner bindings, operational
approval and a separate grant delivery and revocation path.

### Owner revocation without broker availability (local)

When EnrollmentReviews is registered the summary advertises
membershipManagement. GET /team-access/members lists active Neon memberships
independently of OMB availability. The signed-in non-Demo owner sees the
stable member and team IDs, role, version and assigned goal count. The preview
may attach a verified label by team ID and member ID only. If the broker is
unavailable, use the stable IDs; never guess identity from a name.

POST /team-access/revoke accepts memberId, expectedVersion and confirm:true.
The server retrieves the active owner-scoped binding and invokes revokeMember.
A stale version or inactive membership is a conflict. No OMB credential is
needed. Revocation prevents new MCP requests, not requests already admitted.
It preserves assignments and history. Rejoining does not restore old grants.
The owner must refresh after an uncertain outcome, not resend the old decision.
The optional membership provider remains off by default.

The integrated two-client rehearsal exposed a throughput limit: MCP POSTs,
including client setup, share the app's 10/minute per-handler IP limit. HTTP 429
is not evidence of revocation. Keep the limit unchanged for this verification;
space sessions across windows and require HTTP 401 and a successful peer call.

For OMB-backed task leases, see [claim authorization and recovery](omb-claim-recovery.md).

### Removing a member with owner-approved Workroom reads

New project read approvals record the exact member ID and enrollment version.
Approval holds a shared lock on the membership until commit. Membership removal
updates that row first, then revokes its owner-scoped project links in the same
READ COMMITTED transaction. This leaves assignment history intact and releases
the Discord route. Rejoining requires fresh read approval. Claim review and
confirmation require the same membership snapshot as the approved read.

Before enabling reads or rolling back, stop new approvals and check for active
owner read links without a membership snapshot. Do not infer membership from
issuer and subject, even within one owner: multiple teams can share that pair.
Use the existing owner unlink flow and fresh review for any such links before
activation. Do not mix old and new approval writers. The additive migration
does not revoke or reattribute historical grants. Separate project-only grants
are not team memberships. Revocation does not terminate an existing OMB lease.

Test with a disposable migrated PostgreSQL database and the repository Bun
version: project-member-removal.postgres.test.ts covers sibling isolation,
rejoining, stale claim approval and concurrent approval/removal.

### Owner-linked visibility and MCP traffic (candidate)
For an expressly approved owner team only, MCP_OWNER_READ_TEAM_ID must match
the authenticated active membership team. Unset retains team-only access.
Lists, details, parents and children then include that owner's never-shared,
unassigned Goals. Explicit unsharing (nonzero sharing version), another team's
Goals and another owner's Goals remain excluded. Write scope is unchanged.
Do not recreate existing personal Goals to enable team access.

POST /api/mcp uses an aggregate emergency ceiling of 3000/minute per IP
and 600/minute per verified team member or personal/OAuth grant. Authentication
and scope failures return 429 above ten/minute per IP; the failure check runs
after authentication. No change to OAuth or unrelated route limits.
Local: the existing mcp-auth.guard.test.ts:75 unawaited header assertion fails
on both the original and updated guard. Awaited POST denial verified 403 with
the expected insufficient_scope challenge. This is not live evidence.

### Guild roster
Only a trusted host calls reconcileGuildRoster. Supply the independently verified
GitHub owner, fixed team, guild and bot account, excluded ancestry and exact
orchestrator conversations separately from fresh public Discord observations.
Use a single observation on discovery or a deduplicated inventory for backfill.
An existing revocation or role mismatch is reported, never repaired implicitly.
Membership does not issue credentials. Set MCP_TEAM_GUILD_ID for the protected
connector; owner, delivery and activation checks remain independent.
