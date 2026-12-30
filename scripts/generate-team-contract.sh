#!/usr/bin/env bash
set -euo pipefail
source_file="$(cd "$(dirname "$0")/.." && pwd)/src/contracts/team.v1.ts"
mode="${1:?use --write or --check}"
target="${2:?supply a generated UI path}"
emit() { printf '// Generated from Neon Goals Service src/contracts/team.v1.ts. Do not edit.\n'; cat "$source_file"; }
case "$mode" in
  --write) emit > "$target" ;;
  --check) emit | cmp - "$target" ;;
  *) exit 2 ;;
esac
