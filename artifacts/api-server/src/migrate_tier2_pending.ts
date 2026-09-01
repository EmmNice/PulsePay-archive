/**
 * ─────────────────────────────────────────────────────────────────────────────
 * `users.identity_pending_since` — a clock that only measures one thing.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## The bug this exists to fix
 *
 * `kycUpgradeReconciler` decides which Tier 2 upgrades to poll with:
 *
 *     WHERE identity_status = 'PENDING' AND updated_at < now() - interval '30 minutes'
 *
 * and measures "how long has this customer been waiting" from the same `updated_at`.
 *
 * `updated_at` is a generic row-touch timestamp. Dozens of unrelated writes set it —
 * profile edits, compliance re-rating, admin actions, `kyc_status` changes, the card
 * KYC sync. Every one of those:
 *
 *   1. pushed the row back inside the 30-minute cutoff, so a customer whose row was
 *      touched more often than that was NEVER polled; and
 *   2. reset the 72-hour stale clock, so the "a human should look at this" alert could
 *      be deferred forever.
 *
 * Worse, `updated_at` is nullable. `updated_at < cutoff` against NULL is not false, it
 * is unknown — so those rows never match and are excluded from reconciliation
 * permanently, with nothing to indicate it.
 *
 * A column that means "when did this upgrade start" cannot be the same column that
 * means "when did anything about this row last change".
 *
 * ## Backfill
 *
 * Existing PENDING rows are seeded from `updated_at`, which is the best evidence
 * available and is what the reconciler was already using. Rows where that is NULL are
 * seeded from `created_at` so they get a real, finite age instead of staying invisible.
 */

import { pool } from "./db.js";

export const TIER2_PENDING_MIGRATION_MARKER =
  "Tier 2 pending clock: ensured by migrate_tier2_pending.ts at boot";

export function tier2PendingCommands(): string[] {
  return [
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS identity_pending_since TIMESTAMPTZ`,

    /*
     * Backfill, once. `IS NULL` guards it so a restart never rewrites a clock that is
     * already ticking — re-seeding from `updated_at` on every boot would recreate the
     * exact bug this column exists to remove.
     */
    `UPDATE users
        SET identity_pending_since = COALESCE(updated_at, created_at, now())
      WHERE identity_status = 'PENDING'
        AND identity_pending_since IS NULL`,

    /*
     * The reconciler's candidate read: PENDING upgrades, oldest first. Partial, because
     * PENDING is a handful of rows out of the whole user table and there is no reason to
     * index the rest.
     */
    `CREATE INDEX IF NOT EXISTS users_identity_pending_idx
       ON users (identity_pending_since)
       WHERE identity_status = 'PENDING'`,
  ];
}

export interface Tier2PendingMigrationResult {
  columnPresent: boolean;
  indexPresent: boolean;
  backfilled: number;
  /** PENDING rows still lacking a clock. Must be zero, or they stay invisible. */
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
    /*
     * Verified rather than assumed. A PENDING row with no clock is precisely the state
     * that made the original bug undiagnosable, so it is counted and reported rather
     * than left for somebody to discover from a customer complaint.
     */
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
      // Cosmetic provenance only; never worth failing a boot over.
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
