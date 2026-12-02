#!/usr/bin/env bash
# Starts the real server (swift/E2E/server.ts) and runs the Swift end-to-end tests against it.
# Needs Postgres (CLIENTDB_TEST_PG) and `corepack enable && yarn install` at the repo root.
set -euo pipefail
cd "$(dirname "$0")/../.."
log=$(mktemp)
node --import tsx swift/E2E/server.ts >"$log" 2>&1 &
pid=$!
trap 'kill $pid 2>/dev/null; wait $pid 2>/dev/null || true' EXIT
for _ in $(seq 1 120); do
  grep -q '^READY' "$log" && break
  kill -0 $pid 2>/dev/null || { cat "$log"; exit 1; }
  sleep 0.5
done
port=$(grep '^READY' "$log" | awk '{print $2}')
[ -n "$port" ] || { cat "$log"; exit 1; }
echo "server on port $port"
cd swift
CLIENTDB_E2E_URL="http://127.0.0.1:$port/api/sync" swift test --filter "${E2E_FILTER:-E2E}" "$@"
