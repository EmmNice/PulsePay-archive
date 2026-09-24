import { pool } from "./db.js";

export async function runFundingCardsMigration(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS funding_cards (
      id                  SERIAL PRIMARY KEY,
      user_id             VARCHAR NOT NULL REFERENCES users(id),
      provider            TEXT NOT NULL DEFAULT 'flutterwave',
      token_encrypted     TEXT NOT NULL,
      token_fingerprint   TEXT NOT NULL,
      last4               TEXT,
      brand               TEXT,
      issuer              TEXT,
      exp_month           TEXT,
      exp_year            TEXT,
      is_active           BOOLEAN NOT NULL DEFAULT TRUE,
      deactivated_reason  TEXT,
      last_used_at        TIMESTAMP,
      source_reference    TEXT,
      created_at          TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at          TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS funding_cards_user_fingerprint_idx
      ON funding_cards (user_id, token_fingerprint)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS funding_cards_user_active_idx
      ON funding_cards (user_id, is_active, last_used_at)
  `);

  console.log("[Migration] Saved funding cards ready");
}
