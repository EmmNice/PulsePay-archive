/**
 * Premium VIP limit upgrades: the request queue, and the per-user grant.
 *
 * ## Why this is fatal on failure
 *
 * The grant columns are read on the money path. `evaluateSpend` runs inside the debit
 * transaction via `assertSpendWithinLimits`, and it selects `premium_vip_daily_ngn` and
 * friends alongside the tier — so if those columns are absent the SELECT raises, the debit
 * transaction rolls back, and **every transfer in the system fails**, not just a VIP's.
 *
 * That is the opposite of the usual "degrade gracefully" instinct, and it is deliberate:
 * booting an app whose debit path references columns that do not exist would take the whole
 * product down at the first transfer rather than at boot, which is a far worse way to find
 * out. So this throws and `app.ts` lets it stop the boot, consistent with the other
 * money-path migrations.
 *
 * Every statement is idempotent and safe to re-run.
 */
import { pool } from "./db.js";

/**
 * The per-user grant, on `users`.
 *
 * All nullable with no backfill, and that IS the migration's correctness argument: null
 * means "no grant, use the tier table", which is exactly how every existing customer must
 * continue to behave. A default of any number here would silently raise every account's
 * ceiling the moment this ran.
 */
const USER_COLUMNS: { name: string; definition: string }[] = [
  { name: "premium_vip_daily_ngn", definition: "numeric(14,2)" },
  { name: "premium_vip_per_txn_ngn", definition: "numeric(14,2)" },
  { name: "premium_vip_balance_uncapped", definition: "boolean NOT NULL DEFAULT false" },
  { name: "premium_vip_granted_at", definition: "timestamp" },
  { name: "premium_vip_granted_by", definition: "text" },
];

export async function runLimitUpgradeMigration(): Promise<void> {
  for (const column of USER_COLUMNS) {
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ${column.name} ${column.definition}`);
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS limit_upgrade_requests (
      id                       serial PRIMARY KEY,
      user_id                  varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status                   text NOT NULL DEFAULT 'PENDING_VIP_REVIEW',
      document_key             text NOT NULL,
      income_source            text NOT NULL,
      expected_monthly_volume  text NOT NULL,
      address                  text NOT NULL,
      submitted_at             timestamp NOT NULL DEFAULT now(),
      reviewed_by              text,
      reviewed_at              timestamp,
      rejection_reason         text,
      granted_daily_ngn        numeric(14,2),
      granted_per_txn_ngn      numeric(14,2),
      granted_balance_uncapped boolean NOT NULL DEFAULT false
    )
  `);

  /*
   * ONE open request per customer.
   *
   * Partial, on the pending state only, so a customer who was rejected can reapply and an
   * approved customer's history is preserved — the constraint is about not queueing the
   * same person twice, not about limiting how many times they may ask.
   *
   * Enforced in the database rather than by checking-then-inserting in the handler, because
   * two taps on a slow connection are genuinely concurrent and the check-then-act version
   * loses that race.
   */
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS limit_upgrade_requests_one_open_idx
      ON limit_upgrade_requests (user_id)
      WHERE status = 'PENDING_VIP_REVIEW'
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS limit_upgrade_requests_status_idx
      ON limit_upgrade_requests (status, submitted_at)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS limit_upgrade_requests_user_idx
      ON limit_upgrade_requests (user_id, submitted_at)
  `);

  console.log("[Migration] Premium VIP limit upgrade requests ready");
}
