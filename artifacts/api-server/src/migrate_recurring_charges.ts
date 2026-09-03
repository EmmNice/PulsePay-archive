import { pool } from "./db.js";

/**
 * The recurring-charge signal on card transactions.
 *
 * Adds three columns to `card_transactions`:
 *
 *   `provider_category`  — Swerv's `data.category`, verbatim. It was being glued onto the
 *                          description (`"NETFLIX.COM (subscription)"`) and stored nowhere
 *                          queryable, so the only signal the provider gives about recurrence
 *                          lived inside a display string.
 *   `is_recurring`       — the derived verdict, so "what am I paying monthly?" is an indexed
 *                          query rather than a LIKE over free text.
 *   `recurring_reason`   — WHICH signal fired. A boolean alone is unauditable: when a
 *                          customer disputes a charge being listed as a subscription,
 *                          support needs to know why without re-deriving it against rules
 *                          that may have changed since.
 *
 * ## No backfill
 *
 * Existing rows keep `is_recurring = false`. A backfill would have to re-derive the verdict
 * from `description`, which is exactly the packed string this change exists to stop relying
 * on — and it would be re-deriving today's rules over historic charges whose provider
 * category was never captured. The list populates from the next charge at each merchant,
 * which for a monthly subscription is at most one cycle away.
 *
 * ## Failure posture
 *
 * Non-fatal, but only just. If the columns are missing the INSERT in
 * `handleCardTransaction` fails, and card spend silently stops being recorded — the same
 * hazard documented on `runCardMerchantMigration`. It is registered with `logger.error` for
 * that reason, even though it does not abort boot.
 *
 * Idempotent: `ADD COLUMN IF NOT EXISTS` throughout.
 */
const COLUMNS: Array<{ name: string; definition: string }> = [
  { name: "provider_category", definition: "TEXT" },
  { name: "is_recurring", definition: "BOOLEAN NOT NULL DEFAULT FALSE" },
  { name: "recurring_reason", definition: "TEXT" },
];

export async function runRecurringChargesMigration(): Promise<void> {
  for (const col of COLUMNS) {
    await pool.query(
      `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS ${col.name} ${col.definition}`,
    );
  }

  /*
   * The subscriptions view's query: this user's recurring charges, newest first.
   *
   * Partial — `WHERE is_recurring` — because the overwhelming majority of card transactions
   * are not recurring and indexing them would be most of the table for no reader.
   */
  await pool.query(`
    CREATE INDEX IF NOT EXISTS card_transactions_recurring_idx
      ON card_transactions (user_id, merchant_key, created_at DESC)
      WHERE is_recurring
  `);

  console.log("[Migration] Recurring card-charge signal ready");
}
