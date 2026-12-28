# Workroom project approval: OMB lookup

The Nest MCP module reads trusted bindings, not caller-supplied identities.
No bindings means no project candidates. This does not enroll users, create
teams, grant access automatically, or enable the separate team review service.

In addition to WORKROOM_PROJECTS_ENABLED=true, WORKROOM_GRANT_ADMIN_ENABLED=true
and WORKROOM_AGENT_ISSUER, set these on the Service host only:

- WORKROOM_OMB_LOOKUP_SOCKET: absolute path to a private Unix socket supporting
  POST /v1/discord-conversation-principal (one link) and
  POST /v1/discord-conversation-principals (two to 256 links). Use a trusted
  directory. No HTTP fallback.
- WORKROOM_OMB_BINDINGS_FILE: absolute path to a regular, non-symlink file owned
  by the Service user or root, mode 0600, outside the checkout. Replace atomically.
  Example shape (placeholders only):

    {"issuer":"https://fixture.invalid","bearer":"<dedicated lookup-only secret>","teams":[{"ownerId":"<Neon owner>","teamId":"<Neon team>","validUntil":"2027-01-01T00:00:00Z","links":[{"conversationId":"123456789123456789","subject":"<OMB principal>"}]}]}

Never use a Gateway issuance credential. The issuer must match the configured
issuer. Team IDs, conversations and subjects must each be unique across the file.
Only pin reviewed routes and already enrolled members. Reads reload the file and
verify every link for the selected team against the broker within a shared 2.5s
deadline. Missing, disabled or replaced principals invalidate the team snapshot.
Revoke existing project grants separately: removing a pin prevents new approvals,
not existing reads. Explicit owner unlink remains available without the broker.

Deployment requires an approved broker endpoint reachable on the Service host.
An Omarchy-only socket is not directly usable by EC2. Do not expose the broker
publicly. This provider is independent of Gateway MCP admission and task delivery.


## Broker compatibility

Upgrade the private lookup listener first. The plural endpoint accepts only
`{"conversationIds":["...","..."]}` and returns
`{"principals":[{"conversationId":"...","principalId":"..."}, ...]}`
in request order. No owner, team, or expected principal is sent. An unknown
identity denies the entire batch. The Service checks count, order, shape and
every pinned subject without caching or falling back to repeated SSH calls.
An older broker still works for single links but cannot serve multi-link teams.
Rolling back the Service first preserves compatibility with the new listener.

The broker's OMB_DISCORD_LOOKUP_SOCKET must be separate from the issuance socket.
Only relay the lookup socket. The verified local SSH rehearsal used a dedicated
key, pinned host key, a forced socket relay command and disabled forwarding.
Do not reuse the worker staging key. Check actual host latency before rollout;
loopback measurements are not production timings.
