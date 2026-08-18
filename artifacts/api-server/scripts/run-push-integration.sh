#!/usr/bin/env bash
#
# Run the push transport against a throwaway PostgreSQL server.
#
# The normal test suite needs no database. This script exists because a few properties of
# the push transport ARE database properties and cannot be shown any other way:
#
#   - UNIQUE (token) reassigns a shared handset instead of duplicating it
#   - ON CONFLICT (dedupe_key) suppresses a replayed webhook without a prior SELECT
#   - the migration runs twice without complaint, and drops the legacy Web Push table
#   - a receipt reporting DeviceNotRegistered actually sets disabled_at
#
# It starts its own server on a spare port, runs the gated suite, and stops it again.
# Nothing here touches a real environment: the data directory is created fresh and
# removed, and DATABASE_URL is exported only for the child process.
#
#   ./scripts/run-push-integration.sh
#
# Requires the postgres binaries on PATH (initdb, pg_ctl, psql). On Amazon Linux:
#   dnf install -y postgresql18-server postgresql18
#
set -euo pipefail

PORT="${PGPORT:-55432}"
DBNAME="pulsepay_push_test"

# Postgres refuses to run as root. When we are root, run the server as an unprivileged
# account and keep PGDATA in its home — not under /tmp, which some sandboxes wipe between
# commands and which can carry a mount that initdb rejects.
if [ "$(id -u)" = "0" ]; then
  RUNAS="pulsepg"
  id "$RUNAS" >/dev/null 2>&1 || useradd -m "$RUNAS"
  BASE="$(eval echo ~"$RUNAS")/pulsepay-push-test"
else
  RUNAS=""
  BASE="${TMPDIR:-/tmp}/pulsepay-push-test-$$"
fi
PGDATA="$BASE/pgdata"

run() { if [ -n "$RUNAS" ]; then su "$RUNAS" -c "$1"; else bash -c "$1"; fi }

cleanup() {
  run "pg_ctl -D '$PGDATA' -m immediate stop" >/dev/null 2>&1 || true
  rm -rf "$BASE" 2>/dev/null || true
}
trap cleanup EXIT

rm -rf "$BASE"
mkdir -p "$PGDATA"
[ -n "$RUNAS" ] && chown -R "$RUNAS":"$RUNAS" "$BASE"

echo "── $(postgres --version)"
run "initdb -D '$PGDATA' -A trust -U postgres" >/dev/null

# unix_socket_directories inside PGDATA: /var/run/postgresql is not writable by the
# unprivileged account, and pg_ctl fails without a readable explanation when it cannot
# create its socket.
echo "── starting on 127.0.0.1:$PORT"
run "pg_ctl -D '$PGDATA' -l '$PGDATA/server.log' -o '-p $PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=$PGDATA' -w start" >/dev/null

run "psql -h 127.0.0.1 -p $PORT -U postgres -c 'CREATE DATABASE $DBNAME'" >/dev/null
echo "── database $DBNAME ready"

# sslmode=disable: a local throwaway server has no certificate, and dbConfig would
# otherwise try to verify one.
export DATABASE_URL="postgresql://postgres@127.0.0.1:$PORT/$DBNAME?sslmode=disable"
export PUSH_INTEGRATION_DB=1

echo "── running the gated suite"
pnpm exec vitest run src/notifications/__tests__/pushTransport.integration.test.ts "$@"
