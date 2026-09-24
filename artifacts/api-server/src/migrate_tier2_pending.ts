import { pool } from "./db.js";

export const TIER2_PENDING_MIGRATION_MARKER =
  "Tier 2 pending clock: ensured by migrate_tier2_pending.ts at boot";

export function tier2PendingCommands(): string[] {
  return [
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS identity_pending_since TIMESTAMPTZ`,

    `UPDATE users
        SET identity_pending_since = COALESCE(updated_at, created_at, now())
      WHERE identity_status = 'PENDING'
        AND identity_pending_since IS NULL`,

    `CREATE INDEX IF NOT EXISTS users_identity_pending_idx
       ON users (identity_pending_since)
       WHERE identity_status = 'PENDING'`,
  ];
}

export interface Tier2PendingMigrationResult {
  columnPresent: boolean;
  indexPresent: boolean;
  backfilled: number;
  pendingWithoutClock: number;
}

export async function runTier2PendingMigration(): Promise<Tier2PendingMigrationResult> {
  const client = await pool.connect();
  try {
    for (const statement of tier2PendingCommands()) {
      await client.query(statement);
    }

    const col = await client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM information_schema.columns
        WHERE table_name = 'users' AND column_name = 'identity_pending_since'`,
    );
    const idx = await client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM pg_indexes WHERE indexname = 'users_identity_pending_idx'`,
    );
    const filled = await client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM users WHERE identity_pending_since IS NOT NULL`,
    );
    const orphaned = await client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM users
        WHERE identity_status = 'PENDING' AND identity_pending_since IS NULL`,
    );

    const result: Tier2PendingMigrationResult = {
      columnPresent: Number(col.rows[0]?.n ?? 0) === 1,
      indexPresent: Number(idx.rows[0]?.n ?? 0) === 1,
      backfilled: Number(filled.rows[0]?.n ?? 0),
      pendingWithoutClock: Number(orphaned.rows[0]?.n ?? 0),
    };

    try {
      await client.query(
        `COMMENT ON COLUMN users.identity_pending_since IS '${TIER2_PENDING_MIGRATION_MARKER.replace(/'/g, "''")}'`,
      );
    } catch {
    }

    console.log(
      `[Tier2 pending migration] column=${result.columnPresent} index=${result.indexPresent} ` +
        `clocked=${result.backfilled} pendingWithoutClock=${result.pendingWithoutClock}`,
    );
    if (result.pendingWithoutClock > 0) {
      console.warn(
        `[Tier2 pending migration] ${result.pendingWithoutClock} PENDING upgrade(s) have no ` +
          `identity_pending_since. The reconciler treats a missing clock as "very old" so they ` +
          `will still be polled, but investigate why the backfill missed them.`,
      );
    }
    return result;
  } finally {
    client.release();
  }
}
