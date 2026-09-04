import { pool } from "./db.js";

/**
 * `vault_payouts` — vault withdrawals in flight.
 *
 * ## What this enables
 *
 * A vault withdrawal used to credit the wallet inside the same transaction that broke the
 * vault, so there was no interval in which anything could be reconsidered. This table is that
 * interval: a withdrawal writes a `pending` row with an `available_at` thirty minutes out, and
 * a settlement pass credits it once that time arrives. Before then the customer — or support —
 * can cancel, which puts the principal back in the vault.
 *
 * ## Why `gross_amount` is the important column
 *
 * Breaking the vault zeroes `vault_savings.saved_amount`, so once the claim commits this row
 * holds the ONLY record of what the vault contained. It is what settlement pays out and what
 * cancellation restores. A missing or wrong value here loses a customer's principal outright,
 * which is why it is `NOT NULL` with no default.
 *
 * ## Failure posture
 *
 * `error`, not `warn`, and deliberately not fatal.
 *
 * The withdrawal path INSERTs into this table inside the same transaction as the vault claim.
 * If the table is absent that insert throws, the transaction rolls back, and the vault is left
 * exactly as it was — the safe direction: nobody is charged and no principal is stranded. So
 * the server can still serve balances, transfers and bills, and refusing to boot over it would
 * take down far more than it protected. But vault withdrawals are entirely broken until this
 * runs, and an operator needs to be told that in as many words rather than discovering it from
 * a customer.
 *
 * Idempotent: every statement is `IF NOT EXISTS`, and the two `ADD COLUMN` blocks exist so a
 * database that received an earlier revision of this table still converges.
 */
export async function runVaultPayoutMigration(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS vault_payouts (
      id              SERIAL PRIMARY KEY,
      vault_id        INTEGER NOT NULL REFERENCES vault_savings(id),
      user_id         VARCHAR NOT NULL REFERENCES users(id),
      wallet_id       INTEGER NOT NULL REFERENCES wallets(id),
      vault_name      TEXT,
      gross_amount    NUMERIC(12,2) NOT NULL,
      penalty_amount  NUMERIC(12,2) NOT NULL DEFAULT '0.00',
      net_amount      NUMERIC(12,2) NOT NULL,
      status          TEXT NOT NULL DEFAULT 'pending',
      requested_at    TIMESTAMP NOT NULL DEFAULT NOW(),
      available_at    TIMESTAMP NOT NULL,
      credited_at     TIMESTAMP,
      cancelled_at    TIMESTAMP,
      cancelled_by    TEXT,
      failure_reason  TEXT,
      transaction_id  INTEGER
    )
  `);

  for (const col of [
    { name: "vault_name", definition: "TEXT" },
    { name: "cancelled_by", definition: "TEXT" },
    { name: "failure_reason", definition: "TEXT" },
    { name: "transaction_id", definition: "INTEGER" },
  ]) {
    await pool.query(
      `ALTER TABLE vault_payouts ADD COLUMN IF NOT EXISTS ${col.name} ${col.definition}`,
    );
  }

  /*
   * The settlement queue.
   *
   * Partial on `pending` because that is the only status the settlement pass selects, and it
   * is the one that stays small: credited and cancelled rows accumulate for ever and would
   * otherwise make this index grow without bound for no reader. `available_at` second so the
   * scan is already ordered by due time.
   */
  await pool.query(`
    CREATE INDEX IF NOT EXISTS vault_payouts_due_idx
      ON vault_payouts (available_at)
      WHERE status = 'pending'
  `);

  /* The customer's "arriving soon" list, and the vault screen's per-user lookup. */
  await pool.query(`
    CREATE INDEX IF NOT EXISTS vault_payouts_user_idx
      ON vault_payouts (user_id, requested_at DESC)
  `);

  /*
   * At most ONE payout in flight per vault.
   *
   * Belt and braces over the claim itself, which already refuses a second withdrawal because
   * it requires `is_broken = false`. But that guard lives in application code and this one
   * cannot be bypassed: two pending payouts for the same vault would each believe they hold
   * the principal, and cancelling one would restore money the other was still going to pay.
   */
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS vault_payouts_one_pending_per_vault_idx
      ON vault_payouts (vault_id)
      WHERE status = 'pending'
  `);

  console.log("[Migration] Vault payout holds ready");
}
