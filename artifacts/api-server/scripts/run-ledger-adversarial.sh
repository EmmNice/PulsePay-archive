#!/usr/bin/env bash
#
# Run the adversarial ledger harness against a real, throwaway PostgreSQL.
#
# WHY A SCRIPT AND NOT A VITEST SUITE
# The non-concurrent half of the overspend invariant is pinned in
# src/__tests__/ledger-overspend-invariant.test.ts and runs in CI on PGlite. PGlite is a
# single connection, so it cannot express two parallel transactions — and "two
# simultaneous requests must never spend the same balance" is exactly the claim that
# needs real concurrent connections to mean anything. That is what this runs.
#
# USAGE
#   ./scripts/run-ledger-adversarial.sh
#
# It will use an already-running database if you point it at one:
#   LEDGER_TEST_DATABASE_URL=postgres://user:pw@host:5432/throwaway ./scripts/run-ledger-adversarial.sh
#
# Otherwise it starts a disposable container, runs, and cleans up. Either way the target
# database is DROPped and recreated, and the harness refuses hosts that look managed.
set -euo pipefail
cd "$(dirname "$0")/.."

CONTAINER=pulsepay-ledger-adversarial
PORT="${LEDGER_TEST_PORT:-55432}"
STARTED_CONTAINER=0

cleanup() {
  if [ "$STARTED_CONTAINER" = "1" ]; then
    echo "--> removing container $CONTAINER"
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

if [ -z "${LEDGER_TEST_DATABASE_URL:-}" ]; then
  command -v docker >/dev/null 2>&1 || {
    echo "docker not found. Either install it, or run an ephemeral Postgres yourself and set:"
    echo "  LEDGER_TEST_DATABASE_URL=postgres://postgres:pw@127.0.0.1:5432/ledger_test"
    exit 1
  }

  echo "--> starting disposable Postgres on port $PORT"
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  docker run -d --name "$CONTAINER" \
    -e POSTGRES_PASSWORD=ledgertest \
    -e POSTGRES_DB=ledger_test \
    -p "$PORT":5432 \
    postgres:16-alpine >/dev/null
  STARTED_CONTAINER=1

  export LEDGER_TEST_DATABASE_URL="postgres://postgres:ledgertest@127.0.0.1:$PORT/ledger_test"

  echo -n "--> waiting for readiness"
  for _ in $(seq 1 60); do
    if docker exec "$CONTAINER" pg_isready -U postgres -d ledger_test >/dev/null 2>&1; then
      echo " ok"; break
    fi
    echo -n "."; sleep 1
  done
fi

# Host and database only. This printed `${LEDGER_TEST_DATABASE_URL%%\?*}`, which strips the
# query string but KEEPS `user:password@` — so running this in CI put a database password in
# the job log. The userinfo is removed as well now.
target="${LEDGER_TEST_DATABASE_URL%%\?*}"
echo "--> target: $(printf '%s' "$target" | sed -E 's#^([a-zA-Z]+://)[^/@]*@#\1#')"
node scripts/ledger-adversarial.cjs
