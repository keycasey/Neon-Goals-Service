# Protected request startup (Linux, default absent)

The optional serving policy field requestAdmission = "root-broker-v1" replaces the
legacy operator listener in this mode only. Return listener/protocol unchanged.
Omit the entire serving policy for closed staging. No SSH or application
deployment is performed by this code.

The dedicated root broker owns /run/neon-wr-service (0750, group = Node's
nonzero effective GID). After authenticated admission only, bind a fresh
temporary Unix stream socket there, root:ServiceGroup 0660, listen, then
atomically rename without replacement to
<decimal Node PID>-<lowercase SHA256 of exact serving.json bytes>.sock.
No preexisting socket, forwarding, user-chosen path or public listener.
The Service authenticates the root-controlled endpoint via Linux filesystem
ownership, permissions and inode continuity. The broker MUST validate Linux
SO_PEERCRED for the exact live Node PID and UID before writing the first byte.
It must independently pin process lifetime, deployed build, policy and caller,
own deploy exclusion and durable single-use authorization, reject any stale
instance and retain the endpoint through the final read. Do not treat the
filename as a credential. Only request / bind / check frames, no preamble.
Withdraw by disabling new admissions, unlinking the exact owned lease and
closing the peer. The caller is one-shot per startup; never retry ambiguity.
Withdrawal of this stream does not undo a committed database operation,
clear a pending owner window, or disable the separate return path. Reconcile
authoritative state under exclusion before releasing it.

Fixture (not the production broker): build first, use a fresh migrated
pairing_settings_fixture database on a random loopback port, export
PAIRING_SETTINGS_TEST_DATABASE_URL. On Linux with user UID/GID 1000 and
subordinate ID 100000 allocated, from the repo root:

    unshare --map-users=0:100000:1 --map-groups=0:100000:1 --map-current-user -m --setuid 0 --setgid 0 sh -ec 'mount -t tmpfs tmpfs /run; timeout 65 python3 scripts/qa/workroom-admission-fixture.py'

The mount is private to the fixture. Never run against host /run.
