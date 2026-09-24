import { pool } from "./db.js";

export async function runVaultAutoFundMigration(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS vault_auto_fund_schedules (
      id                SERIAL PRIMARY KEY,
      vault_id          INTEGER NOT NULL REFERENCES vault_savings(id),
      user_id           VARCHAR NOT NULL REFERENCES users(id),
      wallet_id         INTEGER NOT NULL REFERENCES wallets(id),
      amount_kobo       INTEGER NOT NULL,
      frequency         TEXT NOT NULL,
      execution_day     INTEGER,
      execution_hour    INTEGER NOT NULL,
      execution_minute  INTEGER NOT NULL DEFAULT 0,
      start_date        TIMESTAMP NOT NULL,
      end_date          TIMESTAMP,
      status            TEXT NOT NULL DEFAULT 'active',
      next_run_at       TIMESTAMP NOT NULL,
      last_run_at       TIMESTAMP,
      cancelled_reason  TEXT,
      created_at        TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at        TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS vault_auto_fund_occurrences (
      id                  SERIAL PRIMARY KEY,
      schedule_id         INTEGER NOT NULL REFERENCES vault_auto_fund_schedules(id),
      vault_id            INTEGER NOT NULL,
      user_id             VARCHAR NOT NULL REFERENCES users(id),
      wallet_id           INTEGER NOT NULL,
      occurrence_key      TEXT NOT NULL,
      scheduled_for       TIMESTAMP NOT NULL,
      amount_kobo         INTEGER NOT NULL,
      status              TEXT NOT NULL,
      skip_reason         TEXT,
      transaction_id      INTEGER,
      reference           TEXT NOT NULL,
      wallet_balance_kobo INTEGER,
      created_at          TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);

  for (const [table, col, definition] of [
    ["vault_auto_fund_schedules", "cancelled_reason", "TEXT"],
    ["vault_auto_fund_schedules", "last_run_at", "TIMESTAMP"],
    ["vault_auto_fund_schedules", "end_date", "TIMESTAMP"],
    ["vault_auto_fund_schedules", "execution_minute", "INTEGER NOT NULL DEFAULT 0"],
    ["vault_auto_fund_occurrences", "skip_reason", "TEXT"],
    ["vault_auto_fund_occurrences", "transaction_id", "INTEGER"],
    ["vault_auto_fund_occurrences", "wallet_balance_kobo", "INTEGER"],
  ] as const) {
    await pool.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${col} ${definition}`);
  }

  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS vault_autofund_occurrence_once
      ON vault_auto_fund_occurrences (schedule_id, occurrence_key)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS vault_autofund_due_idx
      ON vault_auto_fund_schedules (next_run_at)
      WHERE status = 'active'
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS vault_autofund_vault_idx
      ON vault_auto_fund_schedules (vault_id)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS vault_autofund_user_idx
      ON vault_auto_fund_schedules (user_id, created_at DESC)
  `);

  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS vault_autofund_one_live_per_vault
      ON vault_auto_fund_schedules (vault_id)
      WHERE status IN ('active', 'paused')
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS vault_autofund_occ_vault_idx
      ON vault_auto_fund_occurrences (vault_id, scheduled_for DESC)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS vault_autofund_occ_schedule_idx
      ON vault_auto_fund_occurrences (schedule_id, scheduled_for DESC)
  `);

  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_vault_autofund_ref
      ON transactions (gateway_transaction_reference)
      WHERE gateway_transaction_reference LIKE 'VAULT-AF-%'
  `);

  const checks: Array<[string, string, string]> = [
    [
      "vault_auto_fund_schedules",
      "vault_autofund_amount_positive",
      "amount_kobo > 0",
    ],
    [
      "vault_auto_fund_schedules",
      "vault_autofund_frequency_known",
      "frequency IN ('daily', 'weekly', 'monthly')",
    ],
    [
      "vault_auto_fund_schedules",
      "vault_autofund_status_known",
      "status IN ('active', 'paused', 'cancelled')",
    ],
    [
      "vault_auto_fund_schedules",
      "vault_autofund_day_in_range",
      `(frequency = 'daily' AND execution_day IS NULL)
       OR (frequency = 'weekly' AND execution_day BETWEEN 1 AND 7)
       OR (frequency = 'monthly' AND execution_day BETWEEN 1 AND 28)`,
    ],
    [
      "vault_auto_fund_schedules",
      "vault_autofund_time_in_range",
      "execution_hour BETWEEN 0 AND 23 AND execution_minute BETWEEN 0 AND 59",
    ],
    [
      "vault_auto_fund_occurrences",
      "vault_autofund_occ_status_known",
      "status IN ('funded', 'insufficient_funds', 'skipped')",
    ],
    [
      "vault_auto_fund_occurrences",
      "vault_autofund_occ_funded_has_ledger",
      "status <> 'funded' OR transaction_id IS NOT NULL",
    ],
  ];

  for (const [table, name, expression] of checks) {
    await pool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = '${name}') THEN
          ALTER TABLE ${table} ADD CONSTRAINT ${name} CHECK (${expression});
        END IF;
      END $$;
    `);
  }

  for (const indexName of ["vault_autofund_occurrence_once", "uniq_vault_autofund_ref"]) {
    const { rows } = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE indexname = $1`,
      [indexName],
    );
    if (rows.length === 0) {
      throw new Error(
        `[Migration] ${indexName} is missing. Vault auto-funding cannot run safely without it: ` +
          `the once-per-occurrence guarantee is this index, not application code.`,
      );
    }
    if (!/CREATE UNIQUE INDEX/i.test(rows[0].indexdef)) {
      throw new Error(
        `[Migration] ${indexName} exists but is NOT UNIQUE (${rows[0].indexdef}). ` +
          `Auto-funding idempotency would appear configured while providing none.`,
      );
    }
  }

  console.log("[Migration] Vault auto-funding ready");
}
