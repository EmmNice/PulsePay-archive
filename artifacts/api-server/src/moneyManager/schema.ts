import { sql } from "drizzle-orm";
import { db } from "../db.js";

/**
 * Money Manager tables. Created at first use, the same way Fin's planning tables are
 * (see fin/schema.ts), so the feature needs no separate migration step.
 *
 * Budgets and savings goals are not here: they already live in fin_budgets and fin_goals, and
 * savings themselves are Pulse Vaults. These tables hold only what is new:
 *
 *   mm_categories        the customer's own spending categories, matched on narration or payee
 *   mm_salary_plans      what a salary looks like, and whether it may be split automatically
 *   mm_salary_rules      how a salary is split (percentage or fixed amount, into a vault or kept aside)
 *   mm_salary_events     each credit recognised as salary, one row per transaction
 *   mm_salary_allocations each split actually carried out, one row per event and rule
 *   mm_bills             bills the customer tracks, with due dates and reminders
 *   mm_notices           every notification sent, so a repeated sweep never sends one twice
 */
let ready: Promise<void> | null = null;

export function ensureMoneyManagerSchema(): Promise<void> {
  ready ??= createTables().catch((err) => {
    ready = null;
    throw err;
  });
  return ready;
}

async function createTables(): Promise<void> {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS mm_categories (
      id             SERIAL PRIMARY KEY,
      user_id        VARCHAR NOT NULL,
      name           TEXT NOT NULL,
      match_terms    TEXT NOT NULL DEFAULT '',
      monthly_limit  NUMERIC(14,2),
      created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await db.execute(sql`
    CREATE UNIQUE INDEX IF NOT EXISTS mm_categories_user_name ON mm_categories (user_id, lower(name))
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS mm_salary_plans (
      id               SERIAL PRIMARY KEY,
      user_id          VARCHAR NOT NULL UNIQUE,
      employer_name    TEXT,
      expected_amount  NUMERIC(14,2) NOT NULL,
      expected_day     INTEGER NOT NULL CHECK (expected_day BETWEEN 1 AND 31),
      auto_allocate    BOOLEAN NOT NULL DEFAULT false,
      authorised_at    TIMESTAMPTZ,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS mm_salary_rules (
      id          SERIAL PRIMARY KEY,
      plan_id     INTEGER NOT NULL REFERENCES mm_salary_plans(id) ON DELETE CASCADE,
      label       TEXT NOT NULL,
      destination TEXT NOT NULL CHECK (destination IN ('vault', 'set_aside')),
      vault_id    INTEGER,
      mode        TEXT NOT NULL CHECK (mode IN ('percent', 'fixed')),
      value       NUMERIC(14,2) NOT NULL CHECK (value > 0),
      position    INTEGER NOT NULL DEFAULT 0
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS mm_salary_rules_plan ON mm_salary_rules (plan_id, position)`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS mm_salary_events (
      id              SERIAL PRIMARY KEY,
      user_id         VARCHAR NOT NULL,
      transaction_id  INTEGER NOT NULL UNIQUE,
      amount          NUMERIC(14,2) NOT NULL,
      payer_name      TEXT,
      received_at     TIMESTAMPTZ NOT NULL,
      status          TEXT NOT NULL DEFAULT 'detected'
                        CHECK (status IN ('detected', 'allocated', 'partial', 'failed', 'not_authorised')),
      note            TEXT,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
      processed_at    TIMESTAMPTZ
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS mm_salary_events_user ON mm_salary_events (user_id, received_at DESC)`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS mm_salary_allocations (
      id              SERIAL PRIMARY KEY,
      event_id        INTEGER NOT NULL REFERENCES mm_salary_events(id) ON DELETE CASCADE,
      rule_id         INTEGER NOT NULL,
      label           TEXT NOT NULL,
      destination     TEXT NOT NULL,
      vault_id        INTEGER,
      amount          NUMERIC(14,2) NOT NULL,
      status          TEXT NOT NULL CHECK (status IN ('moved', 'set_aside', 'insufficient', 'vault_unavailable', 'failed')),
      transaction_id  INTEGER,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (event_id, rule_id)
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS mm_bills (
      id              SERIAL PRIMARY KEY,
      user_id         VARCHAR NOT NULL,
      name            TEXT NOT NULL,
      category        TEXT NOT NULL DEFAULT 'other',
      amount          NUMERIC(14,2) NOT NULL CHECK (amount > 0),
      frequency       TEXT NOT NULL CHECK (frequency IN ('weekly', 'monthly', 'quarterly', 'yearly')),
      next_due_date   DATE NOT NULL,
      remind_days     INTEGER NOT NULL DEFAULT 2 CHECK (remind_days BETWEEN 0 AND 14),
      last_paid_at    TIMESTAMPTZ,
      is_active       BOOLEAN NOT NULL DEFAULT true,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS mm_bills_user ON mm_bills (user_id, next_due_date)`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS mm_notices (
      dedupe_key  TEXT PRIMARY KEY,
      user_id     VARCHAR NOT NULL,
      sent_at     TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
}
