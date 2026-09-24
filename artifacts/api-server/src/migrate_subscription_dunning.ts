import { pool } from "./db.js";

const SUBSCRIPTION_COLUMNS: { name: string; definition: string }[] = [
  { name: "status", definition: "text NOT NULL DEFAULT 'ACTIVE'" },
  { name: "retry_count", definition: "integer NOT NULL DEFAULT 0" },
  { name: "next_retry_at", definition: "timestamp" },
  { name: "last_attempt_at", definition: "timestamp" },
  { name: "last_charged_at", definition: "timestamp" },
  { name: "last_failure_reason", definition: "text" },
  { name: "current_cycle_key", definition: "text" },
  { name: "updated_at", definition: "timestamp DEFAULT now()" },

  { name: "paused_at", definition: "timestamp" },

  { name: "authorised_at", definition: "timestamp" },
  { name: "authorisation_method", definition: "text" },
  { name: "authorised_max_amount", definition: "numeric(12,2)" },

  { name: "last_warned_cycle_key", definition: "text" },
];

export async function runSubscriptionDunningMigration(): Promise<void> {
  for (const column of SUBSCRIPTION_COLUMNS) {
    await pool.query(`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS ${column.name} ${column.definition}`);
  }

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

  await pool.query(`
    CREATE INDEX IF NOT EXISTS subscriptions_due_idx
      ON subscriptions (is_active, status, next_payment_date)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS subscriptions_upcoming_idx
      ON subscriptions (status, next_payment_date)
      WHERE is_active = true
  `);

  console.log("[Migration] Subscription dunning + billing audit ready");
}
