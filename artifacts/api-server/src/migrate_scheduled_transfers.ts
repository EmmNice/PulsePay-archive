import { pool } from "./db.js";

/**
 * Scheduled transfers (PulsePay to PulsePay), and one row per attempt to pay an occurrence.
 *
 * The runs table's unique key (schedule, occurrence, attempt) is what makes a payment impossible
 * to send twice: the runner inserts the run row in the same transaction as the money, so a second
 * worker, a retry or a restart collides on the key instead of paying again.
 */
export const CREATE_SCHEDULED_TRANSFERS_SQL = `
  CREATE TABLE IF NOT EXISTS scheduled_transfers (
    id SERIAL PRIMARY KEY,
    user_id VARCHAR NOT NULL REFERENCES users(id),
    kind TEXT NOT NULL DEFAULT 'internal' CHECK (kind IN ('internal')),
    to_user_id VARCHAR NOT NULL REFERENCES users(id),
    recipient_name TEXT,
    recipient_account TEXT,
    amount NUMERIC(14, 2) NOT NULL CHECK (amount >= 10),
    note TEXT,
    frequency TEXT NOT NULL CHECK (frequency IN ('once', 'daily', 'weekly', 'monthly')),
    execution_day INTEGER,
    execution_hour INTEGER NOT NULL DEFAULT 9 CHECK (execution_hour BETWEEN 0 AND 23),
    start_date DATE NOT NULL,
    end_date DATE,
    next_run_at TIMESTAMPTZ,
    retrying_for TIMESTAMPTZ,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'cancelled', 'completed')),
    authorisation_method TEXT,
    runs_succeeded INTEGER NOT NULL DEFAULT 0,
    last_run_at TIMESTAMPTZ,
    last_outcome TEXT,
    last_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (user_id <> to_user_id)
  )
`;

export const CREATE_SCHEDULED_TRANSFER_RUNS_SQL = `
  CREATE TABLE IF NOT EXISTS scheduled_transfer_runs (
    id SERIAL PRIMARY KEY,
    schedule_id INTEGER NOT NULL REFERENCES scheduled_transfers(id),
    occurrence_key TEXT NOT NULL,
    attempt INTEGER NOT NULL DEFAULT 1,
    scheduled_for TIMESTAMPTZ NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('succeeded', 'retrying', 'skipped')),
    amount NUMERIC(14, 2) NOT NULL,
    fee NUMERIC(14, 2),
    transaction_id INTEGER,
    reference TEXT,
    reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (schedule_id, occurrence_key, attempt)
  )
`;

export const SCHEDULED_TRANSFER_INDEXES_SQL = [
  `CREATE INDEX IF NOT EXISTS scheduled_transfers_due_idx ON scheduled_transfers (next_run_at) WHERE status = 'active'`,
  `CREATE INDEX IF NOT EXISTS scheduled_transfers_user_idx ON scheduled_transfers (user_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS scheduled_transfer_runs_schedule_idx ON scheduled_transfer_runs (schedule_id, created_at DESC)`,
];

export async function runScheduledTransfersMigration(): Promise<void> {
  await pool.query(CREATE_SCHEDULED_TRANSFERS_SQL);
  await pool.query(CREATE_SCHEDULED_TRANSFER_RUNS_SQL);
  for (const ddl of SCHEDULED_TRANSFER_INDEXES_SQL) await pool.query(ddl);
  console.log("[Migration] Scheduled transfers ready");
}
