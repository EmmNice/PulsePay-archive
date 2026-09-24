import { pool } from "./db.js";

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

  await pool.query(`
    CREATE INDEX IF NOT EXISTS vault_payouts_due_idx
      ON vault_payouts (available_at)
      WHERE status = 'pending'
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS vault_payouts_user_idx
      ON vault_payouts (user_id, requested_at DESC)
  `);

  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS vault_payouts_one_pending_per_vault_idx
      ON vault_payouts (vault_id)
      WHERE status = 'pending'
  `);

  console.log("[Migration] Vault payout holds ready");
}
