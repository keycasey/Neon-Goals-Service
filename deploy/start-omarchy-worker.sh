#!/usr/bin/env bash
set -euo pipefail

if [[ -z ${WORKER_API_KEY:-} || ${#WORKER_API_KEY} -lt 24 ]]; then
  echo 'Missing worker authentication key' >&2
  exit 1
fi

# Use the user's existing supported browser/device sign-in, not the Gateway's
# separate Codex profile or a provider API key.
unset CODEX_HOME
export PATH="$HOME/.local/share/mise/command-wrappers/bin:$PATH"

bind_address=$(/usr/bin/tailscale ip -4)
if [[ ! "$bind_address" =~ ^100\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo 'No Tailscale IPv4 address; refusing to start the worker' >&2
  exit 1
fi
exec ./.venv/bin/python -m uvicorn main:app --host "$bind_address" --port 5000
