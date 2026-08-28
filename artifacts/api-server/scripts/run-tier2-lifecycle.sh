#!/usr/bin/env bash
#
# Prove the Tier 2 upgrade LIFECYCLE against a throwaway PostgreSQL server.
#
# The unit suite needs no database, but the properties this proves ARE database
# properties and cannot be shown any other way:
#
#   - a submitted upgrade leaves kycTier alone (no tier on submission)
#   - a §9b webhook reporting Pending leaves kycTier alone
#   - a §9b webhook reporting Completed raises kycTier to 2 and sets ninVerified
#   - a §9b webhook reporting Declined records the rejection WITHOUT raising the tier
#   - GREATEST() means a late Tier 2 approval cannot demote a Tier 3 customer
#
# The 9PSB call is stubbed at the `upgrade_status` boundary, because the sandbox
# cannot be made to approve an upgrade on demand — a real review is a human/batch
# action on the provider's side. What is stubbed is ONLY the provider's answer; the
# webhook parsing, confirmation, promotion logic and database writes are the real
# code paths. The provider's own approval remains unverified until 9PSB approves the
# real pending upgrade — see docs/9psb-tier2-lifecycle.md.
#
#   ./scripts/run-tier2-lifecycle.sh
#
# Requires the postgres binaries on PATH (initdb, pg_ctl, psql). On Amazon Linux:
#   dnf install -y postgresql18-server postgresql18
#
set -euo pipefail

PORT="${PGPORT:-55433}"
DBNAME="pulsepay_tier2_test"

# Postgres refuses to run as root. When we are root, run the server as an
# unprivileged account and keep PGDATA in its home — not under /tmp, which some
# sandboxes wipe between commands.
if [ "$(id -u)" = "0" ]; then
  RUNAS="pulsepg"
  id "$RUNAS" >/dev/null 2>&1 || useradd -m "$RUNAS"
  BASE="$(eval echo ~"$RUNAS")/pulsepay-tier2-test"
else
  RUNAS=""
  BASE="${TMPDIR:-/tmp}/pulsepay-tier2-test-$$"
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

echo "── starting on 127.0.0.1:$PORT"
run "pg_ctl -D '$PGDATA' -l '$PGDATA/server.log' -o '-p $PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=$PGDATA' -w start" >/dev/null

run "psql -h 127.0.0.1 -p $PORT -U postgres -c 'CREATE DATABASE $DBNAME'" >/dev/null
echo "── database $DBNAME ready"

# sslmode=disable: a local throwaway server has no certificate, and dbConfig would
# otherwise try to verify one.
export DATABASE_URL="postgresql://postgres@127.0.0.1:$PORT/$DBNAME?sslmode=disable"
export TIER2_LIFECYCLE_DB=1

# The webhook is authenticated with Basic Auth (9PSB §9: "username and password",
# not an HMAC — see verifyPsbWebhookBasicAuth). Local throwaway values, so the test
# exercises the real authentication path instead of bypassing it.
export PSB_WEBHOOK_USERNAME="lifecycle-test-user"
export PSB_WEBHOOK_PASSWORD="lifecycle-test-pass"
# The allowlist is a separate concern with its own tests; off here so a delivery
# from 127.0.0.1 is not rejected before it reaches the upgrade logic.
export WEBHOOK_IP_ALLOWLIST_ENABLED="false"

# The schema lives in lib/db; `push` is drizzle-kit against DATABASE_URL, which is
# exported above and points at the throwaway server, never a real environment.
echo "── pushing the schema"
pnpm --filter @workspace/db run push -- --force >/dev/null 2>&1 \
  || pnpm --filter @workspace/db run push-force >/dev/null 2>&1 \
  || { echo "schema push failed — retrying with output"; pnpm --filter @workspace/db run push-force; }

echo "── running the gated lifecycle suite"
pnpm exec vitest run src/__tests__/tier2-lifecycle.integration.test.ts "$@"
