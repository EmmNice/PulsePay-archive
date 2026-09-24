import { pool } from "./db.js";

interface PerformanceIndex {
  name: string;
  table: string;
  definition: string;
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

export interface IndexQueryable {
  query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface IndexMigrationResult {
  created: string[];
  alreadyPresent: string[];
  failed: { name: string; reason: string }[];
  droppedInvalid: string[];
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
    }
  }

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
      await q.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${idx.name} ${idx.definition};`);
      result.created.push(idx.name);
    } catch (err: any) {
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
