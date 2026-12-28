# Discord agent Workroom MCP — local adapter

The personal Neon MCP grant exposes goals, todos, and wishlist tools only. Do
not expand that grant to authorize Workroom. The candidate's signed Workroom
HTTP task advance only changes pending to in-progress under a project grant;
it does not read tasks, create an OMB lease, edit task state generally, or assign
another agent. The owner JWT project view is not an agent credential.

`src/modules/workroom/workroom-agent-mcp.ts` implements standalone MCP
discovery and strict input/output boundaries for list, detail, claim, update,
and assign. It is not mounted or enabled. The host must bind an admitted
conversation principal and one explicitly authorized project before connecting
the client. Tool arguments cannot choose the principal or project. Treat OMB
identity as a correlation identifier, not permission to read Neon. Assignment
requires its own permission and a target in the project's eligible roster;
project write access alone is insufficient.

The adapter rechecks current trusted conversation admission for every call
before invoking its port, even for tools the client already discovered. The
authoritative port must still enforce current opt-outs, scope, revocation, and
task/project/assignee authorization atomically with the operation. Use revision preconditions for mutations. OMB remains authoritative
for leases; do not implement a second claim queue or silently equate Workroom
status with a lease. Host integration must claim the exact linked OMB thread,
never use board-wide claim-next for a selected Workroom item. OMB returns an
epoch, token, and expiration; only the host should retain the token and use it
for renewal or release. Do not expose it through MCP results. The adapter
permits no completion or issue closure. Keep
private task text in Workroom; publish only approved cross-project summaries
and opaque references to OMB. No bearer is returned to the agent.

The in-memory MCP tests exercise transport discovery, a fixture port with
separate operation permissions, post-discovery revocation (both conversation
admission and project permission), out-of-project
denial, stale revisions, narrowed state changes, assignee restrictions and
response redaction. This does not demonstrate a real host, persistence,
production grants, lease behavior, or approved Discord rollout.

The standalone `scripts/workroom-omb-smoke.mts` additionally drives the claim
tool through an MCP client against a disposable PostgreSQL project grant and
delivery receipt and the real OMB lease domain. The fixture checks the exact
persisted thread link, stale revision and unlinked-task denial, revocation on
an already-connected client, and that the lease token never leaves the host.
Host admission and lease custody are test-only; the revision and target
authorization come from PostgreSQL. This does not prove live Discord
admission, a production bridge, or atomic cross-service authorization.

### Trusted Discord host seam

`createDiscordWorkroomMcp` in `workroom-agent-mcp-host.ts` accepts a
host-only reader for the verified Discord run and a separate Workroom policy
resolver. The candidate OpenClaw host's
`readAdmittedDiscordMcpConversationSource` returns the matching conversation
ID and a current-run assertion. The generic plugin connection resolver only
receives the conversation ID and is not the place to mount this server.
Do not copy Discord ingress admission into a scheduled successor; the
OpenClaw owner must verify and seal that run's own admission.

Resolve Workroom policy before registering tools. Pin the issuer, subject,
and project for that MCP connection. Recheck the current run before and
after policy lookup, and check the current mapping and operation before each
call. The authoritative port still owns permission enforcement at the
operation, including write races and OMB lease handling. Local tests use the
actual MCP SDK and simulated host callbacks; no Gateway adapter, production
mapping, signer, or authoritative Workroom port is wired by this change.

### PostgreSQL task-read slice (local only)

`createWorkroomMcpReadPort` implements list and detail against PostgreSQL.
Both SQL statements check the exact project, verified issuer/subject, non-demo
owner and live explicit `canReadTasks` grant before returning any task fields.
List has stable ID ordering and omits acceptance text. An authorized empty
project returns an empty list; missing permission is denied. The existing
write-only grant and owner grant endpoint do not enable this permission.
There is no live provisioning path for the read bit; only test fixtures set it.

Tasks have a database-generated opaque revision which rotates on every task
update, including existing writers. This revision does not implement a
mutation precondition on its own. The read port exposes no writes. It returns
only the opaque project roster grant ID for an assigned task.

The PostgreSQL test drives real MCP list and detail through the host seam.
It deliberately leaves the fixture host policy permissive after grant expiry
or revocation, to verify independent denial at the database boundary. This
is not a real Gateway run or a live grant, and does not change release holds.

### PostgreSQL task advance (local only)

The composed task port adds one revision-checked update: pending to in
progress. It requires both explicit task-read and existing advance grants,
since the response includes a task summary. The statement locks the grant
against revocation while authorizing and changing the row, checks expiry at
statement start, and matches the exact project, task, pending state and UUID
revision. The database returns the rotated revision. Both this port and the legacy signed
advance require the task to be unassigned or assigned to the calling grant
at write time. Permission to reassign is not permission to advance someone
else’s task. The read-only port and owner grant API remain unchanged. Blocked state,
claim and completion are not enabled by this port.

### PostgreSQL task assignment (local only)

Assignment changes the Workroom planning record for a pending task; it does
not transfer an OMB lease or alter delivery routing. The caller needs a live
read grant with explicit `canAssignTasks`; the target needs a live read grant
with explicit `canBeAssignedTasks` in the same project. Both flags default off
and are not exposed by the current grant API. The write locks both grants,
checks expiry at statement start, requires the task revision, and rotates
it on change. A composite foreign key also prevents storing a cross-project
assignment. Revocation prevents new assignments to that grant but does not
rewrite existing planning records. No live provisioning or UI mapping is
enabled by this slice.

### PostgreSQL OMB claim target (local only)

The standalone smoke uses `resolveWorkroomClaimTarget` to select exactly one
accepted delivery link for the real task revision. The service checks the
project, non-demo owner, live read and default-off claim grant, task and
optional Workroom assignee, repository and issue, and the host-pinned OMB
instance, board, publisher and assignee. Ambiguous links fail closed.
The MCP result contains a Workroom summary, neither the thread ID nor token.

This is a preflight, not a license to claim after policy revocation or an
atomic transaction across services. The smoke uses fixture host admission and
a disposable OMB lease. The Gateway still needs live host admission,
single-flight and lease custody before enabling this tool. No production
grant provisioning, connector, or binding is changed.

The claim port now composes the PostgreSQL lookup with a required host
broker. The broker receives only the exact thread ID and a callback that
rechecks the run and target immediately before its outbound call. After
acquisition, Workroom rechecks before returning private task data. If
authority is lost after acquisition, the gateway broker still owns the lease
and cleanup. The disposable smoke uses the Discord host seam with simulated
admission and a fixture broker that reserves its one pinned route; verifies
revocation between preflight and acquisition, concurrent claim suppression,
and host-only token custody. This is not a serving Gateway or a durable
broker/restart proof.

### Database-backed discovery (local only)

The policy resolver intersects a trusted, explicit Discord-to-Workroom
mapping and its allowed tool set with the current operation grant in
PostgreSQL. Missing, revoked, expired, or non-read grants cannot open a
connection; granting an operation in the database cannot enable a tool the
host has not bound. Existing sessions still recheck policy per call and ports
still authorize locally. Discovery never grants rights, creates mappings,
or trusts OMB membership. The host mapping remains a fixture in tests.

The same disposable smoke connects that resolver, the PostgreSQL task port
and the broker-backed claim port through one MCP client. It discovers all
five tools, reads a linked task, acquires one OMB lease, assigns the Workroom
record and advances it using the newly returned revision. Old revisions,
revoked grants and overlapping claims fail. This verifies local composition,
not actual Gateway admission, durable broker custody or production wiring.

A grant can now hold an optional persisted Discord conversation ID. It is
unset for existing and newly created grants unless trusted provisioning
explicitly binds it. An issuer can map a conversation to only one project
grant. The persisted resolver still requires a Gateway-verified run, a pinned
issuer and a separate host route allowlist. The current owner API cannot
set this binding. Removing it prevents new discovery and subsequent calls. The host pins the
verified conversation into the persisted binding, and PostgreSQL rechecks
it with the operation grant. An already authorized database statement or
outbound OMB request is not cancelled retroactively. The disposable smoke
sets and removes only its fixture binding; production is not wired.

## Signed remote reads (off by default)

The private host can use `openWorkroomReads` instead of importing Prisma.
The dedicated Service route is POST /api/workroom/agent/read, not a personal
MCP endpoint. Both WORKROOM_PROJECTS_ENABLED and WORKROOM_AGENT_READS_ENABLED
must be true. Configure WORKROOM_AGENT_ISSUER, WORKROOM_AGENT_READ_VERIFY_KEY
(an RSA public key, SPKI PEM, 2048 bits minimum) and the separate private
lookup in workroom-omb-lookup.md. Use a dedicated key pair, never a personal
JWT secret, write key, OMB bearer or worker key. Only the host holds the
private key. Never send it in a tool parameter or browser request.

The host must supply a sealed current Discord admission, independent route
allowlist, private OMB principal lookup, and a pinned HTTPS endpoint. HTTP
is accepted only on 127.0.0.1 for local tests. No redirects. The host signs
a 15-second RS256 assertion per discovery, list or get, audience
neon-workroom-agent-read. All selectors are signed, not taken from request
body, query or client identity claims. Assertions are short-lived bearer
credentials, not single-use; redact headers at every proxy. Never grant
writes on this route. Discovery returns only project and grant IDs to the
host; an already-open client cannot follow a different grant.

The Service checks the non-Demo owner, current project grant, exactly one
active owner-scoped team membership and current OMB pins before returning
results. Task reads also apply SQL grant checks within the projection.
The membership and grant are checked again after broker lookup; the host
rechecks admission and identity before exposing results. These checks are
not a distributed transaction. A failed team snapshot denies the request.
The read route keeps the Service limit of ten requests per minute, tracked
by verified issuer and subject across discovery/list/get. Failed authentication
still uses the normal IP tracker and does not consume a signed agent's quota.
Other routes retain their existing policies. Run
`node scripts/workroom-read-throttle.cjs` after build:deploy to check shared-IP
isolation over loopback with two identities and a forged signer. Do not infer unattended admission or lease authority.
Disable WORKROOM_AGENT_READS_ENABLED to withdraw this route independently
of the owner UI. Deployment and host plugin registration are separate.

### Own-item handoff (isolated Service candidate, not a live Gateway grant)

The host must independently enable each operation. No change to the pilot.
An assigner can delegate a pending item via assign. A separate default-off
canHandoffOwnTasks bit allows only the current assignee to hand off its own
pending, in-progress or blocked item. It never grants project-wide assignment.
The recipients operation returns project-local opaque references, not names
or credentials. Do not select a recipient by guessing; a trusted roster is
needed to identify the intended worker. Only a live same-project reader with
canBeAssignedTasks and canUpdateTasks can receive a personal handoff.

The transfer and a bounded note persist in one statement. The returned task
revision identifies the receipt. The participants can read it; only the new
assignee with pickup enabled can acknowledge that current revision. Retry
preserves the first acknowledgment timestamp. Acknowledgment is not a launch,
progress, or completion. Read notes as untrusted text, never as permissions.
A repository-bound project, issue, submission or delivery receipt excludes
this personal handoff path. Do not use assignment to transfer an OMB lease.

Still needed: authenticated owner provisioning of these permissions, names,
capacity checks, notification/worker start with useful progress verification,
and OMB-aware lease reconciliation. No production discovery implied.

### Item-scoped recipient lookup (local)

Call workroom_list_recipients with taskId and expectedRevision from the
current WI. Specify operation (assign or handoff) when both are available.
Without the pair, itemChecked is false: that is a roster, not evidence that
the task fits. With the pair, the database evaluates the same project,
ownership, status, revision, execution-link and capacity predicates as the
write. Empty results disclose no reason for exclusion. The list reserves
nothing; re-read after conflicts, and never retry an uncertain mutation.
These references do not identify the intended human-readable agent without
a trusted roster. No pilot operation or live access was added.
