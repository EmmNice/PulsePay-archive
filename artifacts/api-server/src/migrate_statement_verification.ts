/**
 * The table behind the QR code on every Statement of Account.
 *
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * A PDF is trivially editable, so a statement with nothing but a logo on it is not
 * evidence of anything. Each rendered statement now writes a row here and prints a
 * QR code pointing at a public endpoint that reads it back, so whoever is handed
 * the document — a landlord, an employer, a visa officer — can compare what
 * PulsePay says it issued against the paper in front of them.
 *
 * See statement-verification.ts for why the summary is stored rather than signed
 * into the URL: a signed payload would put the customer's closing balance in the
 * URL itself, where every proxy and browser history would keep a copy.
 *
 * Every statement, downloaded or emailed, writes a row. That is deliberate — it
 * doubles as an audit trail of who took a copy of their own statement and when,
 * which is the kind of question that gets asked after an account dispute.
 *
 * Every statement is idempotent, so this is safe on a fresh database or one that
 * has already been migrated.
 */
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
  // The lookup the public endpoint does. Unique because a reference identifies one
  // issued document — a collision would resolve to the wrong statement.
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_${TABLE}_reference ON ${TABLE} (reference);`,
  // "Every statement this customer has taken a copy of", for support and disputes.
  `CREATE INDEX IF NOT EXISTS idx_${TABLE}_user_issued ON ${TABLE} (user_id, issued_at DESC);`,
  // The sweeper below scans on this.
  `CREATE INDEX IF NOT EXISTS idx_${TABLE}_issued_at ON ${TABLE} (issued_at);`,
];

export async function runStatementVerificationMigration(): Promise<void> {
  await pool.query(CREATE_TABLE_SQL);
  for (const sql of INDEXES_SQL) await pool.query(sql);
  console.log(`[StatementVerification] ${TABLE} ready.`);
}
