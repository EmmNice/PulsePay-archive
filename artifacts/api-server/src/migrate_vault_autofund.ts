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
      // Any day of the month; a short month runs on its last day (see monthlyDayIn).
      "vault_autofund_day_in_range_31",
      `(frequency = 'daily' AND execution_day IS NULL)
       OR (frequency = 'weekly' AND execution_day BETWEEN 1 AND 7)
       OR (frequency = 'monthly' AND execution_day BETWEEN 1 AND 31)`,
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

  // The 1-to-28 version is replaced by the 1-to-31 one above.
  await pool.query(`ALTER TABLE vault_auto_fund_schedules DROP CONSTRAINT IF EXISTS vault_autofund_day_in_range`);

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

  /*
   * ── Configuration history ────────────────────────────────────────────────────────────────
   *
   * Added here rather than in a migration of its own because it is part of the same feature: a
   * schedule and the record of what that schedule used to be are one thing, and splitting them
   * across two migrations would allow a deploy in which schedules exist and their history silently
   * does not.
   *
   * Every edit writes a row. `effective_to IS NULL` is the version in force, and the partial unique
   * index below is what makes that a lookup rather than a sort — without it, two open versions
   * would be possible and "what is it now" would have no single answer.
   */
  await pool.query(`
    CREATE TABLE IF NOT EXISTS vault_auto_fund_config_versions (
      id               SERIAL PRIMARY KEY,
      schedule_id      INTEGER NOT NULL REFERENCES vault_auto_fund_schedules(id),
      vault_id         INTEGER NOT NULL,
      user_id          VARCHAR NOT NULL,
      wallet_id        INTEGER NOT NULL,
      amount_kobo      INTEGER NOT NULL,
      frequency        TEXT NOT NULL,
      execution_day    INTEGER,
      execution_hour   INTEGER NOT NULL,
      execution_minute INTEGER NOT NULL DEFAULT 0,
      start_date       TIMESTAMP NOT NULL,
      end_date         TIMESTAMP,
      status           TEXT NOT NULL,
      effective_from   TIMESTAMP NOT NULL DEFAULT now(),
      effective_to     TIMESTAMP,
      change_reason    TEXT NOT NULL,
      changed_by       TEXT NOT NULL,
      created_at       TIMESTAMP NOT NULL DEFAULT now()
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS vault_autofund_cfg_schedule_idx
      ON vault_auto_fund_config_versions (schedule_id, effective_from DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS vault_autofund_cfg_user_idx
      ON vault_auto_fund_config_versions (user_id, effective_from DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS vault_autofund_cfg_vault_idx
      ON vault_auto_fund_config_versions (vault_id, effective_from DESC)
  `);

  /** At most one open version per schedule. Drizzle cannot express the predicate. */
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS vault_autofund_cfg_one_open
      ON vault_auto_fund_config_versions (schedule_id)
      WHERE effective_to IS NULL
  `);

  for (const [name, expression] of [
    ["vault_autofund_cfg_amount_positive", "amount_kobo > 0"],
    ["vault_autofund_cfg_frequency_known", "frequency IN ('daily', 'weekly', 'monthly')"],
    ["vault_autofund_cfg_status_known", "status IN ('active', 'paused', 'cancelled')"],
    [
      "vault_autofund_cfg_interval_sane",
      "effective_to IS NULL OR effective_to >= effective_from",
    ],
  ] as const) {
    await pool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = '${name}') THEN
          ALTER TABLE vault_auto_fund_config_versions
            ADD CONSTRAINT ${name} CHECK (${expression});
        END IF;
      END $$;
    `);
  }

  /*
   * Backfill an opening version for every schedule that predates this table.
   *
   * `effective_from` is the schedule's own `created_at`, NOT now: claiming the current settings
   * began at the moment of migration would be a false statement about when they took effect, and
   * that statement would be read back to a customer.
   *
   * These rows carry change_reason 'created' and changed_by 'system:backfill' so they are
   * distinguishable from a version actually observed being created — which matters, because a
   * backfilled schedule genuinely has no earlier configuration on record and Fin must say so
   * rather than presenting the backfill as the original.
   */
  await pool.query(`
    INSERT INTO vault_auto_fund_config_versions (
      schedule_id, vault_id, user_id, wallet_id, amount_kobo, frequency,
      execution_day, execution_hour, execution_minute, start_date, end_date,
      status, effective_from, effective_to, change_reason, changed_by
    )
    SELECT
      s.id, s.vault_id, s.user_id, s.wallet_id, s.amount_kobo, s.frequency,
      s.execution_day, s.execution_hour, s.execution_minute, s.start_date, s.end_date,
      s.status, COALESCE(s.created_at, s.start_date), NULL, 'created', 'system:backfill'
    FROM vault_auto_fund_schedules s
    WHERE NOT EXISTS (
      SELECT 1 FROM vault_auto_fund_config_versions v WHERE v.schedule_id = s.id
    )
  `);

  const { rows: openVersions } = await pool.query<{ indexdef: string }>(
    `SELECT indexdef FROM pg_indexes WHERE indexname = 'vault_autofund_cfg_one_open'`,
  );
  if (openVersions.length === 0 || !/CREATE UNIQUE INDEX/i.test(openVersions[0]!.indexdef)) {
    throw new Error(
      "[Migration] vault_autofund_cfg_one_open is missing or not UNIQUE. Configuration history " +
        "would permit two current versions of one schedule, and 'what is my Auto Fund now' would " +
        "have no single answer.",
    );
  }

  console.log("[Migration] Vault auto-funding ready");
}
