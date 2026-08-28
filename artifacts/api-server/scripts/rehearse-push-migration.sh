#!/usr/bin/env bash
#
# Rehearse the push migration against the REAL schema, on a throwaway database.
#
# `run-push-integration.sh` proves the transport works, but it creates only `users` and
# `notifications` — the two tables the foreign keys need. That is enough to test behaviour
# and not enough to trust a production migration, which meets the whole schema.
#
# This does the upgrade the way staging will:
#
#   1. push the real drizzle schema  → every table the app defines
#   2. rewind the push tables        → the state a database created BEFORE this change is
#                                      in: no push_devices/outbox/receipts, and a
#                                      push_subscriptions table with a row in it
#   3. run the real migration        → the exact function app.ts calls at boot
#   4. verify, read-only             → scripts/verify-push-schema.ts
#   5. exercise the constraint that matters — a shared handset reassigning, and the
#                                      cascade when an account is deleted
#
# Step 2 is the point. Pushing the current schema alone creates the push tables directly,
# so the migration would have nothing to do and the upgrade path would go untested.
# Production has the legacy table; this reproduces that.
#
#   ./scripts/rehearse-push-migration.sh
#
# Requires the postgres binaries on PATH. On Amazon Linux:
#   dnf install -y postgresql18-server postgresql18
#
set -euo pipefail

PORT="${PGPORT:-55434}"
DBNAME="pulsepay_rehearsal"
HERE="$(cd "$(dirname "$0")" && pwd)"
API="$(cd "$HERE/.." && pwd)"
REPO="$(cd "$API/../.." && pwd)"

if [ "$(id -u)" = "0" ]; then
  RUNAS="pulsepg"
  id "$RUNAS" >/dev/null 2>&1 || useradd -m "$RUNAS"
  BASE="$(eval echo ~"$RUNAS")/pulsepay-rehearsal"
else
  RUNAS=""
  BASE="${TMPDIR:-/tmp}/pulsepay-rehearsal-$$"
fi
PGDATA="$BASE/pgdata"
SQLDIR="$BASE/sql"

run() { if [ -n "$RUNAS" ]; then su "$RUNAS" -c "$1" </dev/null; else bash -c "$1" </dev/null; fi }

# SQL goes through files, never through nested -c quoting: an unterminated quote inside
# `su -c "psql -c '...'"` leaves psql waiting on stdin, which looks exactly like a hang.
sql_file() { run "psql -h 127.0.0.1 -p $PORT -U postgres -d $DBNAME -v ON_ERROR_STOP=1 -q -f '$1'"; }
sql_value() { run "psql -h 127.0.0.1 -p $PORT -U postgres -d $DBNAME -v ON_ERROR_STOP=1 -At -f '$1'"; }

cleanup() {
  run "pg_ctl -D '$PGDATA' -m immediate stop" >/dev/null 2>&1 || true
  rm -rf "$BASE" 2>/dev/null || true
}
trap cleanup EXIT

rm -rf "$BASE"; mkdir -p "$PGDATA" "$SQLDIR"
[ -n "$RUNAS" ] && chown -R "$RUNAS":"$RUNAS" "$BASE"

echo "══ $(postgres --version)"
run "initdb -D '$PGDATA' -A trust -U postgres" >/dev/null
run "pg_ctl -D '$PGDATA' -l '$PGDATA/server.log' -o '-p $PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=$PGDATA' -w start" >/dev/null
run "psql -h 127.0.0.1 -p $PORT -U postgres -c 'CREATE DATABASE $DBNAME'" >/dev/null

export DATABASE_URL="postgresql://postgres@127.0.0.1:$PORT/$DBNAME?sslmode=disable"

# ── 1 ────────────────────────────────────────────────────────────────────────
echo "══ 1. pushing the real drizzle schema"
( cd "$REPO/lib/db" && ./node_modules/.bin/drizzle-kit push --force >/dev/null 2>&1 )

cat > "$SQLDIR/count.sql" <<'SQL'
SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public';
SQL
chmod -R a+rX "$SQLDIR"
TABLES="$(sql_value "$SQLDIR/count.sql")"
echo "   $TABLES tables created"

# ── 2 ────────────────────────────────────────────────────────────────────────
echo "══ 2. rewinding to the pre-migration state"
cat > "$SQLDIR/rewind.sql" <<'SQL'
DROP TABLE IF EXISTS push_receipts;
DROP TABLE IF EXISTS push_outbox;
DROP TABLE IF EXISTS push_devices;

-- The Web Push table this change replaced, with a row in it so the migration's DROP has
-- something real to remove rather than an empty shell.
CREATE TABLE push_subscriptions (
  id         serial PRIMARY KEY,
  user_id    varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint   text NOT NULL,
  p256dh     text NOT NULL,
  auth       text NOT NULL,
  created_at timestamp NOT NULL DEFAULT now()
);

INSERT INTO users (id, email) VALUES
  ('rehearsal-user-a', 'a@example.com'),
  ('rehearsal-user-b', 'b@example.com')
ON CONFLICT (id) DO NOTHING;

INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
VALUES ('rehearsal-user-a', 'https://fcm.googleapis.com/legacy/abc', 'p256dh-value', 'auth-value');
SQL
cat > "$SQLDIR/legacy-count.sql" <<'SQL'
SELECT count(*) FROM push_subscriptions;
SQL
chmod -R a+rX "$SQLDIR"
sql_file "$SQLDIR/rewind.sql"
echo "   push_devices/outbox/receipts dropped; push_subscriptions present with $(sql_value "$SQLDIR/legacy-count.sql") row(s)"

# ── 3 ────────────────────────────────────────────────────────────────────────
echo "══ 3. running the real migration (the same function app.ts calls at boot)"
( cd "$API" && ./node_modules/.bin/tsx scripts/run-push-migration.ts ) 2>&1 | sed 's/^/   /'

# ── 4 ────────────────────────────────────────────────────────────────────────
echo "══ 4. verifying, read-only"
( cd "$API" && ./node_modules/.bin/tsx scripts/verify-push-schema.ts ) 2>&1 | sed 's/^/   /'

# ── 5 ────────────────────────────────────────────────────────────────────────
echo "══ 5. exercising the constraints on the real schema"
cat > "$SQLDIR/handset.sql" <<'SQL'
-- The reassignment savePushDevice depends on. Two rows, or one still owned by A, means
-- B's handset would receive A's transaction alerts.
INSERT INTO push_devices (user_id, token, platform, last_seen_at)
VALUES ('rehearsal-user-a', 'ExponentPushToken[rehearsal]', 'android', now())
ON CONFLICT (token) DO UPDATE SET user_id = excluded.user_id, disabled_at = NULL;

INSERT INTO push_devices (user_id, token, platform, last_seen_at)
VALUES ('rehearsal-user-b', 'ExponentPushToken[rehearsal]', 'android', now())
ON CONFLICT (token) DO UPDATE SET user_id = excluded.user_id, disabled_at = NULL;
SQL
cat > "$SQLDIR/handset-check.sql" <<'SQL'
SELECT count(*) || ':' || coalesce(max(user_id), 'none')
  FROM push_devices WHERE token = 'ExponentPushToken[rehearsal]';
SQL
cat > "$SQLDIR/cascade.sql" <<'SQL'
DELETE FROM users WHERE id = 'rehearsal-user-b';
SQL
cat > "$SQLDIR/cascade-check.sql" <<'SQL'
SELECT count(*) FROM push_devices WHERE token = 'ExponentPushToken[rehearsal]';
SQL
chmod -R a+rX "$SQLDIR"

sql_file "$SQLDIR/handset.sql"
HANDSET="$(sql_value "$SQLDIR/handset-check.sql")"
echo "   shared token → rows:owner = $HANDSET"
if [ "$HANDSET" != "1:rehearsal-user-b" ]; then
  echo "   FAIL — expected exactly 1 row owned by rehearsal-user-b"
  exit 1
fi

sql_file "$SQLDIR/cascade.sql"
LEFT="$(sql_value "$SQLDIR/cascade-check.sql")"
echo "   after deleting the owning account, rows left = $LEFT"
[ "$LEFT" = "0" ] || { echo "   FAIL — cascade did not remove the device"; exit 1; }

echo
echo "══ rehearsal complete: migration applied cleanly to the full $TABLES-table schema"
