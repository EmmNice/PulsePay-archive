/**
 * The indexes the hot read paths need.
 *
 * ## Why these were missing
 *
 * ~60 tables are declared and only 17 had any index. The gap mattered most on
 * `transactions`, which is the largest table and sits on the two hottest customer reads
 * (history and the money summary) — it had nothing beyond its primary key and a unique on
 * `wallet_transaction_reference`. Every ledger read was therefore a sequential scan plus an
 * in-memory sort, and the web client was polling it every 8 seconds.
 *
 * A `.references()` foreign key does NOT create an index in PostgreSQL. That is the trap
 * behind most of the others: `notifications.user_id`, `bank_transfers.user_id`,
 * `virtual_cards.user_id` and `active_sessions.user_id` all look indexed in the schema and
 * are not.
 *
 * ## Why a migration and not `drizzle-kit push`
 *
 * Deploys do not run push, so an index that exists only in `lib/db/schema.ts` does not
 * exist in production. Same reasoning as every other `migrate_*.ts` here.
 *
 * ## CREATE INDEX CONCURRENTLY, and what it costs
 *
 * A plain `CREATE INDEX` takes an ACCESS EXCLUSIVE lock, blocking every read AND write to
 * the table for the duration of the build. On `transactions` in production that is an
 * outage of the entire product for as long as the build takes.
 *
 * `CONCURRENTLY` avoids the lock. The trade-offs it brings, all of which are handled below:
 *
 *   - It cannot run inside a transaction block. Each statement is therefore issued on its
 *     own, and `pool.query` does not wrap them.
 *   - It can leave an INVALID index behind if it fails midway. An invalid index is not used
 *     by the planner but does slow writes, so the next boot must clean it up rather than
 *     skip it — `IF NOT EXISTS` alone would see the invalid index and do nothing, leaving
 *     the table permanently unindexed and slightly slower. Step 1 drops invalid ones first.
 *   - It is slower and does two passes over the table. Acceptable: it runs once, at boot,
 *     while the previous release is still serving.
 *
 * Every statement is idempotent, so this is safe on a fresh database, a partially-indexed
 * one, or one where it has already run.
 */
import { pool } from "./db.js";

interface PerformanceIndex {
  name: string;
  table: string;
  /** The full CREATE statement, minus IF NOT EXISTS handling. */
  definition: string;
  /** What gets slower without it. Printed when the index is created. */
  serves: string;
}

export const PERFORMANCE_INDEXES: readonly PerformanceIndex[] = [
  {
    name: "transactions_from_wallet_created_idx",
    table: "transactions",
    definition: "ON transactions (from_wallet_id, created_at DESC)",
    serves: "the outgoing leg of a customer's ledger read",
  },
  {
    name: "transactions_to_wallet_created_idx",
    table: "transactions",
    definition: "ON transactions (to_wallet_id, created_at DESC)",
    serves: "the incoming leg of a customer's ledger read",
  },
  {
    name: "transactions_status_created_idx",
    table: "transactions",
    definition: "ON transactions (status, created_at)",
    serves: "the stale-pending reconciliation sweeps",
  },
  {
    name: "notifications_user_created_idx",
    table: "notifications",
    definition: "ON notifications (user_id, created_at DESC)",
    serves: "the notification list and the unread count fetched on every app open",
  },
  {
    name: "bank_transfers_user_created_idx",
    table: "bank_transfers",
    definition: "ON bank_transfers (user_id, created_at DESC)",
    serves: "the customer's transfer history",
  },
  {
    name: "bank_transfers_status_created_idx",
    table: "bank_transfers",
    definition: "ON bank_transfers (status, created_at)",
    serves: "the pending-transfer reconciliation cron",
  },
  {
    name: "virtual_cards_user_created_idx",
    table: "virtual_cards",
    definition: "ON virtual_cards (user_id, created_at DESC)",
    serves: "the card list",
  },
  {
    name: "security_events_created_idx",
    table: "security_events",
    definition: "ON security_events (created_at DESC)",
    serves: "the admin security view",
  },
  {
    name: "security_events_severity_created_idx",
    table: "security_events",
    definition: "ON security_events (severity, created_at DESC)",
    serves: "filtering security events by severity",
  },
  {
    name: "security_events_type_created_idx",
    table: "security_events",
    definition: "ON security_events (type, created_at DESC)",
    serves: "filtering security events by type",
  },
  {
    name: "platform_revenue_type_created_idx",
    table: "platform_revenue",
    definition: "ON platform_revenue (type, created_at)",
    serves: "revenue reporting and the statement fee lookup",
  },
  {
    name: "active_sessions_user_idx",
    table: "active_sessions",
    definition: "ON active_sessions (user_id)",
    serves: "the device list and revoke-all-others",
  },
] as const;

/** Minimal surface, so the whole pass can run against a throwaway Postgres in tests. */
export interface IndexQueryable {
  query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface IndexMigrationResult {
  created: string[];
  alreadyPresent: string[];
  /** Indexes that could not be built. Named so the failure is actionable. */
  failed: { name: string; reason: string }[];
  /** Invalid leftovers from a previous interrupted run, dropped before rebuilding. */
  droppedInvalid: string[];
  /** Tables that do not exist yet — not an error on a partially-migrated database. */
  skippedMissingTable: string[];
}

export async function ensurePerformanceIndexes(
  q: IndexQueryable = pool,
): Promise<IndexMigrationResult> {
  const result: IndexMigrationResult = {
    created: [],
    alreadyPresent: [],
    failed: [],
    droppedInvalid: [],
    skippedMissingTable: [],
  };

  /*
   * ── 1. Clear out invalid indexes from an interrupted previous run ──────────
   *
   * `CREATE INDEX CONCURRENTLY` that fails leaves the index present but INVALID. The
   * planner will not use it, yet every write still maintains it — the worst of both. And
   * because it EXISTS, an `IF NOT EXISTS` retry would silently do nothing, so the table
   * would stay unindexed for ever with no error anywhere. Dropping first is what makes the
   * retry actually retry.
   */
  const invalid = await q
    .query<{ indexname: string }>(
      `SELECT c.relname AS indexname
         FROM pg_class c
         JOIN pg_index i ON i.indexrelid = c.oid
        WHERE NOT i.indisvalid
          AND c.relname = ANY($1::text[]);`,
      [PERFORMANCE_INDEXES.map((i) => i.name)],
    )
    .catch(() => ({ rows: [] as { indexname: string }[] }));

  for (const row of invalid.rows) {
    try {
      await q.query(`DROP INDEX IF EXISTS ${row.indexname};`);
      result.droppedInvalid.push(row.indexname);
    } catch {
      /* Reported by the create step below if it still cannot proceed. */
    }
  }

  // ── 2. Which tables actually exist, and which indexes are already there ────
  const { rows: existing } = await q.query<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes WHERE indexname = ANY($1::text[]);`,
    [PERFORMANCE_INDEXES.map((i) => i.name)],
  );
  const present = new Set(existing.map((r) => r.indexname));

  const { rows: tables } = await q.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = current_schema()
        AND table_name = ANY($1::text[]);`,
    [[...new Set(PERFORMANCE_INDEXES.map((i) => i.table))]],
  );
  const tableExists = new Set(tables.map((r) => r.table_name));

  // ── 3. Build the missing ones, one statement at a time ────────────────────
  for (const idx of PERFORMANCE_INDEXES) {
    if (present.has(idx.name)) {
      result.alreadyPresent.push(idx.name);
      continue;
    }
    if (!tableExists.has(idx.table)) {
      result.skippedMissingTable.push(idx.name);
      continue;
    }
    try {
      /*
       * CONCURRENTLY cannot run inside a transaction block, so this must be its own
       * statement — never batched with others and never inside `db.transaction`.
       */
      await q.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${idx.name} ${idx.definition};`);
      result.created.push(idx.name);
    } catch (err: any) {
      /*
       * Recorded rather than thrown. A missing index is a slow product, not a broken one —
       * refusing to boot over it would turn a performance problem into an outage. The
       * summary below is loud, and `verify:performance-indexes` exits non-zero.
       */
      result.failed.push({ name: idx.name, reason: String(err?.message ?? err) });
    }
  }

  return result;
}

export async function runPerformanceIndexMigration(): Promise<void> {
  const r = await ensurePerformanceIndexes();

  for (const name of r.droppedInvalid) {
    console.warn(
      `[Migration] dropped INVALID index ${name} left by an interrupted run — rebuilding it.`,
    );
  }
  if (r.created.length > 0) {
    for (const name of r.created) {
      const idx = PERFORMANCE_INDEXES.find((i) => i.name === name);
      console.log(`[Migration] created index ${name} — serves ${idx?.serves ?? "?"}`);
    }
  }
  if (r.alreadyPresent.length > 0) {
    console.log(`[Migration] ${r.alreadyPresent.length} performance index(es) already present`);
  }
  if (r.skippedMissingTable.length > 0) {
    console.log(
      `[Migration] skipped ${r.skippedMissingTable.length} index(es) whose table does not exist yet`,
    );
  }
  for (const f of r.failed) {
    console.error(
      `[Migration] ⛔ could not create index ${f.name}: ${f.reason}. ` +
        "The queries it serves will fall back to a sequential scan. " +
        "Run `pnpm --filter @workspace/api-server run verify:performance-indexes` for the full picture.",
    );
  }
}
