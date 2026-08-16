#!/usr/bin/env bash
#
# Run the database transfer without installing PostgreSQL client tools locally.
#
#   export SOURCE_DATABASE_URL='postgres://…neon.tech/neondb?sslmode=require'
#   export TARGET_DATABASE_URL='postgres://postgres:PW@….rds.amazonaws.com:5432/postgres'
#   ./artifacts/api-server/transfer-in-docker.sh --preflight    # rehearsal, writes nothing
#   ./artifacts/api-server/transfer-in-docker.sh                # the real thing
#
# Everything is passed through to db-transfer.mjs, so --dump-only, --restore-only and
# --force work the same way.
#
# The client tools have to be at least as new as the SOURCE server, and getting a
# specific PostgreSQL major installed on a laptop is its own small adventure — more so on
# Windows or macOS. This pins version 18 from Amazon's own repository inside a container,
# so the version rule is satisfied by construction rather than by whatever the machine
# happens to have.
#
# The URLs are passed as environment variables, never as arguments, so they do not appear
# in the process list. The dump is written to a directory you choose, on the host, because
# it contains customer data in the clear and must not vanish into a deleted container.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DUMP_DIR="${DB_TRANSFER_DIR:-$REPO_ROOT/.db-transfer}"

if [ -z "${SOURCE_DATABASE_URL:-}" ] && [ -z "${TARGET_DATABASE_URL:-}" ]; then
  echo "Set SOURCE_DATABASE_URL and TARGET_DATABASE_URL first." >&2
  exit 1
fi

mkdir -p "$DUMP_DIR"
echo "Dump directory (on this machine): $DUMP_DIR"

# node_modules must already be installed on the host, because db-transfer.mjs imports pg.
if [ ! -d "$REPO_ROOT/node_modules" ]; then
  echo "Run 'pnpm install' first — the transfer needs the pg package." >&2
  exit 1
fi

docker run --rm -i \
  -v "$REPO_ROOT":/repo \
  -v "$DUMP_DIR":/dump \
  -w /repo/artifacts/api-server \
  -e SOURCE_DATABASE_URL \
  -e TARGET_DATABASE_URL \
  -e DB_TRANSFER_DIR=/dump \
  node:22-bookworm bash -c '
    set -e
    export DEBIAN_FRONTEND=noninteractive
    echo "Installing PostgreSQL 18 client tools…"
    apt-get update -qq >/dev/null 2>&1
    apt-get install -y -qq curl ca-certificates gnupg lsb-release >/dev/null 2>&1
    install -d /usr/share/postgresql-common/pgdg
    curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
      -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc
    echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] \
http://apt.postgresql.org/pub/repos/apt $(lsb_release -cs)-pgdg main" \
      > /etc/apt/sources.list.d/pgdg.list
    apt-get update -qq >/dev/null 2>&1
    apt-get install -y -qq postgresql-client-18 >/dev/null 2>&1
    export PATH="/usr/lib/postgresql/18/bin:$PATH"
    exec node db-transfer.mjs "$@"
  ' -- "$@"
