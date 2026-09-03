import { pool } from "./db.js";

/**
 * Give subscriptions something to deliver.
 *
 * ## What was wrong
 *
 * `subscriptions` held a name, an amount, a frequency and a due date. The engine debited the
 * wallet on schedule, wrote a `type: "subscription"` ledger row and advanced the date — and
 * never called a vendor. A customer could create "MTN Airtime ₦1,000 monthly" and be debited
 * every month for nothing, with no trace of anything being wrong: the money moved exactly as
 * recorded, to nowhere.
 *
 * ## What this adds
 *
 * `subscriptions.biller_kind` + `biller_params` — the delivery target. Nullable, and null
 * stays a supported state: it means "debit only", which is precisely what every existing row
 * already does, so this migration does not change the behaviour of a single stored
 * subscription. Nothing is inferred from `name`.
 *
 * `subscription_billing_attempts.delivery_status` + `delivery_ref` + `delivery_detail` — the
 * fate of the thing the money bought, kept separate from `outcome` because CHARGED with a
 * failed delivery is the case that must remain visible. Folding the two together would
 * either lose the charge (making a billed cycle look unbilled, and therefore re-billable) or
 * lose the delivery failure.
 *
 * ## Failure posture
 *
 * `error`, not `warn`. The engine WRITES `delivery_status` on every renewal, so if these
 * columns are missing the attempt INSERT fails — and that insert is inside the same
 * transaction as the debit, so the whole charge rolls back. The safe direction (nobody is
 * charged) but a silently broken biller, which an operator needs told about.
 *
 * Idempotent: `ADD COLUMN IF NOT EXISTS` throughout, no backfill.
 */
const SUBSCRIPTION_COLUMNS: Array<{ name: string; definition: string }> = [
  { name: "biller_kind", definition: "TEXT" },
  { name: "biller_params", definition: "JSONB" },
];

const ATTEMPT_COLUMNS: Array<{ name: string; definition: string }> = [
  { name: "delivery_status", definition: "TEXT" },
  { name: "delivery_ref", definition: "TEXT" },
  { name: "delivery_detail", definition: "TEXT" },
];

export async function runSubscriptionDeliveryMigration(): Promise<void> {
  for (const col of SUBSCRIPTION_COLUMNS) {
    await pool.query(
      `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS ${col.name} ${col.definition}`,
    );
  }
  for (const col of ATTEMPT_COLUMNS) {
    await pool.query(
      `ALTER TABLE subscription_billing_attempts ADD COLUMN IF NOT EXISTS ${col.name} ${col.definition}`,
    );
  }

  /*
   * The operator's queue: charges whose delivery never resolved.
   *
   * Partial, on the two states that need a human or a reconciler — a row sitting in
   * `pending` means the customer has paid and we do not know what they received, which is
   * the single most important row in this table.
   */
  await pool.query(`
    CREATE INDEX IF NOT EXISTS subscription_attempts_delivery_open_idx
      ON subscription_billing_attempts (delivery_status, created_at)
      WHERE delivery_status IN ('pending', 'processing')
  `);

  console.log("[Migration] Subscription delivery targets ready");
}
