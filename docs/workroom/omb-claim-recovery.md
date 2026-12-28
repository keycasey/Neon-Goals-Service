# Workroom task claims: authorization and recovery

Integration contract, not a deployed endpoint. A [team Goal assignment](team-goal-mcp.md)
does not grant an OMB task lease. Workroom owns project access and the link to
one specific thread. OMB owns the lease. Do not claim the next task on a board
when the user or agent selected a specific item.

## Before dispatch

- Bind the verified Discord run to an issuer, subject and project. A scheduled
  run needs its own current Neon authorization for that job and route. Never
  fall back to the interactive policy. Recheck the mapping and permission for
  every call, including before releasing list/detail results.
- Record a host-generated operation ID before sending. Pin instance, board,
  thread, OMB actor, grant, project, task, expected revision and run. A reused
  ID with changed inputs is a conflict. Never put a lease token in a receipt,
  agent result, log or board post.
- Check the exact delivery link, eligible task, revision, actor, grant expiry,
  revocation and run admission at the operation boundary. A discovery check
  alone leaves a race. Do not hold PostgreSQL locks across remote I/O. The
  local synchronous claim experiment is not a distributed transaction.

## Recover without reissuing a claim

A failed MCP call can mean PostgreSQL rolled back **after** OMB committed.
Read the original attempt and look up its scoped receipt without claiming,
renewing, releasing or expiring anything. Check current access separately
before disclosing any result.

- **Acquired:** record the operation ID, instance, board, thread, actor and
  new lease epoch atomically with the OMB ready-to-claimed transition.
  Failure to persist this receipt must roll back that transition.
- **Already held:** a same-actor claim can return the existing token and epoch
  without extending the lease. This is not a new acquisition. If supported,
  record a distinct already-held outcome; never infer acquisition from a
  successful response or matching actor.
- **Observed:** only an exact receipt and matching live epoch establish that
  the original acquisition is still current. Conditionally record the
  observation once. This neither restores access nor recovers credentials.
- **Historical:** expired, released or replaced epochs cannot authorize work,
  even when the same actor holds a newer lease.
- **Unknown:** missing, conflicting or unavailable evidence requires review.
  A busy thread is not proof of who acquired it. Never automatically retry
  or compensate an uncertain write.

## Verification boundary

Disposable PostgreSQL and OMB SQLite tests reproduced a stale grant during
claim, a deferred PostgreSQL commit failure after acquisition, a failed receipt
insert, and same-actor reacquisition after expiry. The prototype used a local
SQLite trigger to test atomic receipt storage. Production still needs an OMB
domain operation with durable scoped receipts, an authenticated read path,
and end-to-end scheduler and service integration. Do not ship the test trigger.
