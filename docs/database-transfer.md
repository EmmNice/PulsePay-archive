# Moving the database to another server

Written for the Neon → AWS RDS move, but nothing here is specific to those two.

`pg_dump | pg_restore` is three commands, and all of the risk lives in what those commands
do not do. `pnpm --filter @workspace/api-server db:transfer` wraps them with the checks
that matter for a ledger:

| Risk | What the tool does |
|---|---|
| `pg_restore` exits 0 having skipped rows | Compares **every table's row count** afterwards; one mismatch fails the run |
| Sequences restart at 1, so the next insert collides | Compares sequence values; fails if the target is behind |
| Restoring twice silently doubles every table | Refuses a non-empty target unless `--force` |
| `pg_dump` cannot read a server newer than itself | Checks client vs server version up front |
| Customer financial data crossing the wire | Requires TLS, verified against the bundled Amazon authorities for an RDS target |
| A failure leaving the target half-populated | `--single-transaction`, so a failed restore rolls back to empty |

## Before you start

**The encryption keys are not in the database.** BVN, NIN, face templates and card PANs
are encrypted with `KYC_ENCRYPTION_KEY`, which lives in the environment. The new
deployment must keep the **same** `KYC_ENCRYPTION_KEY` and `ENCRYPTION_KEY`. Change either
and the rows arrive intact and permanently unreadable — and nothing reports it until a
customer's identity data fails to decrypt. This cannot be detected by looking at the rows
afterwards, which is why it is the first thing the tool says.

You need PostgreSQL client tools at least as new as the **source** server:

```bash
apt-get install postgresql-client-18     # Debian/Ubuntu
brew install libpq                       # macOS
```

## Rehearse it first

`--preflight` checks everything checkable and writes nothing to either database. Run this
before booking a maintenance window, not inside one:

```bash
SOURCE_DATABASE_URL="…" TARGET_DATABASE_URL="…" \
  pnpm --filter @workspace/api-server db:transfer --preflight
```

It confirms both strings parse and connect, reports both server versions and sizes, counts
every row on the source, and reconciles extensions. Verified: the target's table count is
unchanged afterwards.

The extension check matters more than it sounds. A dump carries `CREATE EXTENSION` for
everything installed on the source, and managed providers each allow their own set. **Neon
installs `pg_stat_statements` by default and RDS does not enable it in a fresh instance.**
Because the restore runs in a single transaction, one unavailable extension rolls the
entire thing back. Preflight names it up front:

```
✗ TARGET does not offer 1 extension(s) the SOURCE uses: pg_stat_statements
✗ Refusing to start a restore that is going to roll back.
```

Fix by enabling it on the target, or dropping it on the source if unused:

```bash
psql "$SOURCE_DATABASE_URL" -c 'drop extension pg_stat_statements'
```

## Without installing PostgreSQL locally

The client tools must be at least as new as the source server, and installing a specific
major on a laptop is its own adventure. This pins version 18 inside a container:

```bash
export SOURCE_DATABASE_URL='postgres://…neon.tech/neondb?sslmode=require'
export TARGET_DATABASE_URL='postgres://postgres:PW@….rds.amazonaws.com:5432/postgres'

./artifacts/api-server/transfer-in-docker.sh --preflight   # rehearsal
./artifacts/api-server/transfer-in-docker.sh               # the real run
```

Needs only Docker and `pnpm install` already done. The URLs are passed as environment
variables rather than arguments, so they never appear in the process list, and the dump is
written to `.db-transfer/` on your machine rather than inside a container that disappears.

## Straight through

Best with the application stopped, or during a window when nothing is writing. Anything
written to the source after the dump starts is not copied.

```bash
SOURCE_DATABASE_URL="postgres://…neon.tech/neondb?sslmode=require" \
TARGET_DATABASE_URL="postgres://postgres:PASSWORD@your-instance.rds.amazonaws.com:5432/postgres" \
  pnpm --filter @workspace/api-server db:transfer
```

Percent-encode `/`, `?` and `#` in passwords — `%2F`, `%3F`, `%23`. Those three characters
and only those three break the parser.

A successful run ends with a per-table comparison and:

```
✓ Verified — 1,400 rows in 52 tables, 48 sequences, all matching
```

## In two halves

When the source is about to expire and the target is not ready, take the dump now:

```bash
SOURCE_DATABASE_URL="…" pnpm --filter @workspace/api-server db:transfer --dump-only
```

It prints the working directory. Restore later with the row counts recorded at dump time,
so verification is still against the source as it was:

```bash
DB_TRANSFER_DIR=/tmp/pulsepay-transfer-XXXX TARGET_DATABASE_URL="…" \
  pnpm --filter @workspace/api-server db:transfer --restore-only
```

The dump contains customer data in the clear. Delete it when you are done.

## Checking the copy independently

`db:transfer` verifies against its own bookkeeping. `db:compare` asks both databases
directly, and checks two things row counts cannot tell you:

```bash
SOURCE="…" TARGET="…" pnpm --filter @workspace/api-server db:compare
```

- **The money.** Matching row counts are necessary, not sufficient — a numeric column
  arriving truncated keeps the count and changes the balance. It compares
  `sum(wallets.balance)`, `sum(transactions.amount)` and `sum(platform_revenue.amount)`.
- **The ciphertext.** An md5 digest over the encrypted BVN column, ordered by id. Encrypted
  data has to survive byte-for-byte or it will not decrypt with the same key, and a digest
  is the only way to see that from outside.

Run it **again after cutover**, where its verdict inverts: divergence on the target is now
what you want, because it means writes are landing there. Divergence on the *source* would
mean traffic is still reaching the old database.

## Afterwards

```bash
DATABASE_URL="$TARGET_DATABASE_URL" pnpm --filter @workspace/api-server db:doctor
```

Then point `DATABASE_URL` at the target and redeploy. Keep the old server reachable until
the new deployment has served real traffic — rolling back is only possible while it is.

## If the target is not empty

Deliberate, because restoring on top of existing rows duplicates them:

```bash
psql "$TARGET_DATABASE_URL" -c "drop schema public cascade; create schema public;"
```

## Starting fresh instead

Only if there is no data to carry — this creates the schema with **no customers, no
wallets, no history**:

```bash
DATABASE_URL="$TARGET_DATABASE_URL" pnpm --filter @workspace/db run push
```

## Verified by execution

The whole path was run against a PostgreSQL 16 source carrying the real 52-table schema
and 1,400 seeded rows, transferred into an empty PostgreSQL 18 target — the version pairing
of the actual move:

- non-empty target refused
- `pg_dump` 18.6 read the PostgreSQL 16 server
- 1,400 rows, 52 tables, 48 sequences all matched
- `sum(balance)` identical on both sides: `3137500.00`
- `nextval()` on the target continued at 901 rather than 1
- the server booted against the transferred database with no `[BOOT]` failures and
  `/api/health` returning 200
