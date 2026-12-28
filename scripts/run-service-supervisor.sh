#!/usr/bin/env bash
set -uo pipefail

service_root=/var/www/Neon-Goals-Service
state_dir=/home/ec2-user/.neon-goals
mkdir -p "$state_dir"

exec 9>"$state_dir/service.lock"
flock -n 9 || exit 0

echo $$ >"$state_dir/service.pid"
cd "$service_root"

child_pid=
stop_requested=false

handle_stop() {
  stop_requested=true
  if [ -n "$child_pid" ] && kill -0 "$child_pid" 2>/dev/null; then
    kill "$child_pid" 2>/dev/null || true
  fi
}

cleanup() {
  handle_stop
  unlink "$state_dir/service.pid" 2>/dev/null || true
}

trap handle_stop TERM INT
trap cleanup EXIT

while [ "$stop_requested" = "false" ]; do
  # Keep the API available after a crash, but never re-arm pairing on
  # unresolved recovery or an unreadable hold. Only the operator clears it.
  pairing_env=()
  if ! /usr/bin/python3 -I -B - <<'PYTHON'
import os
root = os.open('/var/lib', os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    os.stat('neon-workroom-recovery.hold', dir_fd=root, follow_symlinks=False)
except FileNotFoundError:
    pass
else:
    raise SystemExit(1)
PYTHON
  then
    pairing_env=(WORKROOM_OWNER_PAIRING_ENABLED=false)
  fi
  env "${pairing_env[@]}" PORT=3001 \
    WORKROOM_PAIRING_PROCESS_ROLE=serving \
    WORKROOM_PAIRING_SERVING_FILE="$state_dir/workroom-pairing/serving.json" \
    WORKROOM_CLAIM_SERVING_FILE="$state_dir/workroom-claim/serving.json" \
    NODE_ENV=production \
    MCP_ENABLED=true \
    MCP_OAUTH_ENABLED=true \
    MCP_PUBLIC_BASE_URL=https://goals.keycasey.com/api \
    MCP_PERSONAL_GRANTS_ENABLED=false \
    node dist/src/main.js >>"$state_dir/service.log" 2>&1 9>&- &
  child_pid=$!
  if [ "$stop_requested" = "true" ]; then handle_stop; fi
  wait "$child_pid"
  service_exit=$?
  if [ "$stop_requested" = "true" ]; then
    # Preserve the supervisor lock until the child has released Unix sockets.
    wait "$child_pid" 2>/dev/null || true
    child_pid=
    exit 0
  fi
  child_pid=
  printf '%s service exited with code %s; restarting in 2s\n' "$(date -u +%FT%TZ)" "$service_exit" >>"$state_dir/service.log"
  sleep 2
done
