/**
 * Subscription dunning + billing audit schema.
 *
 * ## Why this is fatal on failure
 *
 * The billing engine's at-most-once guarantee is the partial unique index created
 * below — not its control flow. `billSubscription` debits the wallet and inserts a
 * CHARGED attempt row in the same transaction, and relies on that index to reject
 * the insert if the cycle has already been billed, rolling the debit back with it.
 *
 * Without the index, that INSERT always succeeds and the only thing standing
 * between a customer and a double charge is the claim — which is sound, but is
 * exactly the kind of reasoning that a crash between the debit and the date
 * advance defeats. Booting the biller without its uniqueness constraint would mean
 * running a payment system whose safety property is a comment. So this throws, and
 * `app.ts` lets it stop the boot, consistent with the other four money-path
 * migrations.
 *
 * Every statement is idempotent and safe to re-run.
 */
import { pool } from "./db.js";

/**
 * Columns added to `subscriptions`.
 *
 * `status` is backfilled from `is_active` so that pre-existing rows begin life in
 * the state they were already effectively in. Anything inactive becomes CANCELLED
 * rather than SUSPENDED: those rows were switched off by a customer through the
 * cancel route, which is the only thing that could have set the flag before this
 * migration existed.
 */
const SUBSCRIPTION_COLUMNS: { name: string; definition: string }[] = [
  { name: "status", definition: "text NOT NULL DEFAULT 'ACTIVE'" },
  { name: "retry_count", definition: "integer NOT NULL DEFAULT 0" },
  { name: "next_retry_at", definition: "timestamp" },
  { name: "last_attempt_at", definition: "timestamp" },
  { name: "last_charged_at", definition: "timestamp" },
  { name: "last_failure_reason", definition: "text" },
  { name: "current_cycle_key", definition: "text" },
  { name: "updated_at", definition: "timestamp DEFAULT now()" },

  /** Customer-initiated pause. See SUBSCRIPTION_STATUS.PAUSED in subscriptions/policy.ts. */
  { name: "paused_at", definition: "timestamp" },

  /*
   * ── THE MANDATE ────────────────────────────────────────────────────────────
   *
   * Evidence that the customer authorised this recurring debit, and the ceiling they agreed to.
   * Deliberately a record rather than a stored credential — see the schema docblock for why a
   * replayable token would be a bearer credential for someone else's wallet with nothing to
   * present it to.
   *
   * All three are NULLABLE and stay null on existing rows, which is the grandfathering rule:
   * a subscription created before the mandate existed keeps billing its stored amount, but
   * `authorised_max_amount IS NULL` means no ceiling was ever consented to, so the engine must
   * refuse to re-price such a row UPWARD. Backfilling a ceiling here would be inventing consent
   * that was never given.
   */
  { name: "authorised_at", definition: "timestamp" },
  { name: "authorisation_method", definition: "text" },
  { name: "authorised_max_amount", definition: "numeric(12,2)" },

  /** The cycle already warned about, so the hourly pre-debit sweep cannot re-warn. */
  { name: "last_warned_cycle_key", definition: "text" },
];

export async function runSubscriptionDunningMigration(): Promise<void> {
  for (const column of SUBSCRIPTION_COLUMNS) {
    await pool.query(`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS ${column.name} ${column.definition}`);
  }

  // Backfill status for rows that predate the column. Only touches rows still at
  // the default, so re-running cannot overwrite a state the engine has since set.
  await pool.query(`
    UPDATE subscriptions
       SET status = 'CANCELLED'
     WHERE is_active = false
       AND status = 'ACTIVE'
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS subscription_billing_attempts (
      id                 serial PRIMARY KEY,
      subscription_id    integer NOT NULL,
      wallet_id          integer NOT NULL,
      cycle_key          text NOT NULL,
      attempt_number     integer NOT NULL,
      outcome            text NOT NULL,
      amount             numeric(12,2) NOT NULL,
      balance_at_attempt numeric(12,2),
      transaction_id     integer,
      detail             text,
      created_at         timestamp NOT NULL DEFAULT now()
    )
  `);

  /*
   * THE guarantee: at most one successful charge per subscription per cycle.
   *
   * Partial, on `outcome = 'CHARGED'`, so that the failed attempts and the dunning
   * retries — which are many per cycle by design — are unaffected. A second
   * CHARGED row for a cycle raises 23505 and takes the debit down with it.
   */
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS subscription_billing_attempts_charged_cycle_idx
      ON subscription_billing_attempts (subscription_id, cycle_key)
      WHERE outcome = 'CHARGED'
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS subscription_billing_attempts_sub_idx
      ON subscription_billing_attempts (subscription_id, created_at)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS subscription_billing_attempts_outcome_idx
      ON subscription_billing_attempts (outcome, created_at)
  `);

  // The due-set query filters on these three and orders by the due date. Without
  // an index the biller table-scans on every pass.
  await pool.query(`
    CREATE INDEX IF NOT EXISTS subscriptions_due_idx
      ON subscriptions (is_active, status, next_payment_date)
  `);

  /*
   * The pre-debit warning sweep looks for rows becoming due in the next 24 hours — a different
   * query from the due-set above, which wants `next_payment_date <= now`. Without this it scans
   * every subscription in the table every hour.
   */
  await pool.query(`
    CREATE INDEX IF NOT EXISTS subscriptions_upcoming_idx
      ON subscriptions (status, next_payment_date)
      WHERE is_active = true
  `);

  console.log("[Migration] Subscription dunning + billing audit ready");
}
