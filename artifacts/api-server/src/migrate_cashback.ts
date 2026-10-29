import { pool } from "./db";

/**
 * Cashback: a balance per customer, the reward quoted at the moment of purchase, and an
 * append-only log of every movement.
 *
 *   cashback_accounts  one row per customer. balance can never go below zero (CHECK).
 *   cashback_quotes    what a purchase was promised, captured with the purchase, so an admin
 *                      changing the percentage later cannot change what an earlier purchase earns.
 *   cashback_entries   EARN, REDEEM, RESTORE, REVERSAL. UNIQUE (source_transaction_id, kind) is
 *                      what makes every movement happen at most once, however many times a
 *                      reconciler, retry or replay asks. A trigger refuses UPDATE and DELETE.
 *
 * The main wallet is untouched: cashback is not part of wallets.balance, so no transfer,
 * withdrawal or card funding path can spend it.
 */
export const CASHBACK_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS cashback_accounts (
     user_id    varchar PRIMARY KEY,
     balance    numeric(14,2) NOT NULL DEFAULT 0,
     updated_at timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT cashback_balance_sane CHECK (balance <> 'NaN'::numeric AND balance >= 0)
   )`,
  `CREATE TABLE IF NOT EXISTS cashback_quotes (
     transaction_id  integer PRIMARY KEY,
     user_id         varchar NOT NULL,
     wallet_id       integer NOT NULL,
     kind            text NOT NULL CHECK (kind IN ('airtime','data')),
     price           numeric(14,2) NOT NULL CHECK (price > 0),
     applied         numeric(14,2) NOT NULL DEFAULT 0 CHECK (applied >= 0 AND applied <= price),
     base            numeric(14,2) NOT NULL CHECK (base >= 0),
     percent         numeric(7,4),
     quote_amount    numeric(14,2) NOT NULL DEFAULT 0 CHECK (quote_amount >= 0 AND quote_amount <= base),
     rule_source     text,
     created_at      timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS cashback_entries (
     id                    serial PRIMARY KEY,
     user_id               varchar NOT NULL,
     kind                  text NOT NULL CHECK (kind IN ('EARN','REDEEM','RESTORE','REVERSAL')),
     amount                numeric(14,2) NOT NULL CHECK (amount > 0),
     source_transaction_id integer NOT NULL,
     balance_after         numeric(14,2) NOT NULL CHECK (balance_after >= 0),
     percent               numeric(7,4),
     note                  text,
     actor                 text NOT NULL DEFAULT 'system',
     created_at            timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT cashback_entries_once UNIQUE (source_transaction_id, kind)
   )`,
  `CREATE INDEX IF NOT EXISTS cashback_entries_user_idx ON cashback_entries (user_id, created_at DESC)`,
  // The wallet leg of a restore, once per purchase, enforced by the database.
  `CREATE UNIQUE INDEX IF NOT EXISTS uniq_cashback_restore_ref ON transactions (gateway_transaction_reference)
     WHERE gateway_transaction_reference LIKE 'CASHBACK-RESTORE-%'`,
  `CREATE OR REPLACE FUNCTION cashback_entries_immutable() RETURNS trigger AS $$
   BEGIN
     RAISE EXCEPTION 'cashback_entries is append-only';
   END;
   $$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS cashback_entries_no_change ON cashback_entries`,
  `CREATE TRIGGER cashback_entries_no_change BEFORE UPDATE OR DELETE ON cashback_entries
     FOR EACH ROW EXECUTE FUNCTION cashback_entries_immutable()`,
  `CREATE OR REPLACE FUNCTION cashback_quotes_immutable() RETURNS trigger AS $$
   BEGIN
     RAISE EXCEPTION 'cashback_quotes is append-only';
   END;
   $$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS cashback_quotes_no_change ON cashback_quotes`,
  `CREATE TRIGGER cashback_quotes_no_change BEFORE UPDATE OR DELETE ON cashback_quotes
     FOR EACH ROW EXECUTE FUNCTION cashback_quotes_immutable()`,
  // Cashback comes only from the per-network percentages in Biller Settings. The old default
  // rates, per-purchase cap and budget are retired; remove their rows so none can come back.
  `DELETE FROM bank_controls WHERE key IN
     ('airtime_commission_percent', 'data_commission_percent', 'cashback_max_per_txn_ngn', 'cashback_budget_ngn')`,
];

export async function runCashbackMigration(): Promise<void> {
  for (const stmt of CASHBACK_SQL) await pool.query(stmt);
  console.log("[Migration] Cashback tables ready");
}
