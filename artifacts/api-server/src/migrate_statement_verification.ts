import { pool } from "./db.js";

export const TABLE = "statement_verifications";

export const CREATE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS ${TABLE} (
    id                serial PRIMARY KEY,
    reference         varchar(19) NOT NULL,
    user_id           varchar NOT NULL,
    period_from       timestamp NOT NULL,
    period_to         timestamp NOT NULL,
    opening_balance   numeric(14,2),
    closing_balance   numeric(14,2),
    total_credits     numeric(14,2) NOT NULL DEFAULT '0.00',
    total_debits      numeric(14,2) NOT NULL DEFAULT '0.00',
    transaction_count integer NOT NULL DEFAULT 0,
    account_name      text NOT NULL,
    account_number    varchar(32),
    currency          varchar(8) NOT NULL DEFAULT 'NGN',
    issued_at         timestamp NOT NULL DEFAULT now()
  );
`;

export const INDEXES_SQL = [
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_${TABLE}_reference ON ${TABLE} (reference);`,
  `CREATE INDEX IF NOT EXISTS idx_${TABLE}_user_issued ON ${TABLE} (user_id, issued_at DESC);`,
  `CREATE INDEX IF NOT EXISTS idx_${TABLE}_issued_at ON ${TABLE} (issued_at);`,
];

export async function runStatementVerificationMigration(): Promise<void> {
  await pool.query(CREATE_TABLE_SQL);
  for (const sql of INDEXES_SQL) await pool.query(sql);
  console.log(`[StatementVerification] ${TABLE} ready.`);
}
