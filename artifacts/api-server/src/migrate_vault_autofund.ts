import { pool } from "./db.js";

/**
 * `vault_auto_fund_schedules` + `vault_auto_fund_occurrences` — recurring wallet → vault funding.
 *
 * ## What this enables
 *
 * A customer sets "₦5,000 into Rent every Monday at 09:00" and a background worker moves it. It is a
 * budgeting tool: money goes from one place the customer owns to another place the customer owns,
 * nothing is earned, and no third party is involved.
 *
 * ## Why the constraints matter more than the tables
 *
 * The DDL is unremarkable. What has to be right is the set of things the database refuses:
 *
 *   1. **`vault_autofund_occurrence_once`** — `UNIQUE (schedule_id, occurrence_key)`. This is the
 *      whole idempotency guarantee. The engine inserts the occurrence in the SAME transaction as the
 *      debit and the vault credit, so a retry, a crash between the money and the bookkeeping, two
 *      replicas racing on the same due row, or an operator re-running the sweep by hand all collide
 *      here and the second one rolls back. Nothing is remembered in application code.
 *   2. **`uniq_vault_autofund_ref`** — the same guarantee one layer down, on the ledger itself, so a
 *      duplicate `transactions` row is impossible even if this table were bypassed entirely. The
 *      bill-refund path uses exactly this shape (`uniq_bill_refund_ref`).
 *   3. **`vault_autofund_one_live_per_vault`** — at most one active-or-paused schedule per vault. Two
 *      live schedules would double every debit and neither would look wrong on its own.
 *   4. The CHECK constraints, which pin days 1–28 for monthly and 1–7 for weekly, a positive amount,
 *      and `funded ⇒ transaction_id IS NOT NULL`. That last one is the invariant that a funded
 *      occurrence can never exist without the ledger row proving it.
 *
 * `verify()` at the end re-reads the two unique indexes from `pg_indexes` and THROWS if either is
 * missing or non-unique. Copied from `migrate_idempotency.ts`, for its reason: an idempotency
 * constraint that silently failed to apply would leave the feature looking configured while
 * providing nothing, and the symptom would be a customer debited twice.
 *
 * ## Failure posture
 *
 * `error` and NOT fatal for the tables, matching `migrate_vault_payouts.ts`. The engine claims from
 * `vault_auto_fund_schedules`; if it does not exist the claim throws, the worker logs and returns,
 * and no money moves — the safe direction. Everything else in the server keeps working, and refusing
 * to boot would take down transfers and bills to protect a feature nobody has enabled yet.
 *
 * The unique-index verification is the exception and DOES throw, because a table without its
 * once-only constraint is worse than no table: the worker would run and would double-debit.
 *
 * Idempotent throughout: `IF NOT EXISTS` everywhere, plus an `ADD COLUMN` convergence loop so a
 * database that received an earlier revision still arrives at the same shape.
 */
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

  /* Convergence for a database that received an earlier revision of either table. */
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

  /*
   * ── THE ONCE-ONLY CONSTRAINT ────────────────────────────────────────────────
   *
   * Everything else in this feature is a convenience. This is the guarantee.
   */
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS vault_autofund_occurrence_once
      ON vault_auto_fund_occurrences (schedule_id, occurrence_key)
  `);

  /*
   * The worker's queue. Partial on the statuses it selects, because `cancelled` rows accumulate for
   * ever and no reader wants them — the same reasoning as `vault_payouts_due_idx`.
   */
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

  /*
   * At most ONE live schedule per vault.
   *
   * Partial on the two non-terminal statuses, so a cancelled schedule stays as history and does not
   * block the customer setting up a new one. Two live schedules on one vault would each debit on
   * their own cadence and each would look correct in isolation.
   */
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS vault_autofund_one_live_per_vault
      ON vault_auto_fund_schedules (vault_id)
      WHERE status IN ('active', 'paused')
  `);

  /* The customer's occurrence history, newest first. */
  await pool.query(`
    CREATE INDEX IF NOT EXISTS vault_autofund_occ_vault_idx
      ON vault_auto_fund_occurrences (vault_id, scheduled_for DESC)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS vault_autofund_occ_schedule_idx
      ON vault_auto_fund_occurrences (schedule_id, scheduled_for DESC)
  `);

  /*
   * ── THE LEDGER-SIDE DUPLICATE GUARD ─────────────────────────────────────────
   *
   * Partial on the reference prefix, so it indexes only this feature's rows and not the whole
   * `transactions` table — which is the largest in the system. Same construction as
   * `uniq_bill_refund_ref`.
   *
   * This is what makes "no duplicate financial movement" true independently of the occurrence table.
   * If a future code path ever writes this reference without an occurrence row, the ledger still
   * refuses the second one.
   */
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_vault_autofund_ref
      ON transactions (gateway_transaction_reference)
      WHERE gateway_transaction_reference LIKE 'VAULT-AF-%'
  `);

  /*
   * CHECK constraints, added defensively.
   *
   * `ADD CONSTRAINT` has no `IF NOT EXISTS` in the Postgres versions this targets, so each is
   * wrapped in a DO block that looks in `pg_constraint` first. They are also declared in
   * `schema.ts`; both exist because a `drizzle push` database and a `migrate_*` database must end up
   * identical, and `vaultAndSpendGuards`-style tests read one against the other.
   */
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

  /*
   * ── VERIFY, AND REFUSE TO PRETEND ───────────────────────────────────────────
   *
   * The two indexes below are the only reason it is safe to run a worker that debits wallets on a
   * timer. If either is absent or non-unique, the feature is not "degraded" — it is a double-debit
   * waiting for the first retry, and the symptom reaches a customer's balance before it reaches a
   * log. So this throws, unlike everything above it.
   */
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
