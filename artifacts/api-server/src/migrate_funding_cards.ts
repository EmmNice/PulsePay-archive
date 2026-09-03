import { pool } from "./db.js";

/**
 * Saved debit cards for one-tap wallet funding.
 *
 * Creates `funding_cards`, which holds the gateway's reusable charge token — encrypted —
 * plus the handful of clear fields a customer needs to recognise the card.
 *
 * ## Why the unique index is over a digest
 *
 * `token_encrypted` is AES-256-GCM with a random IV, so the same token encrypts
 * differently every time and a unique index over it would never collide. Dedupe is
 * therefore on `token_fingerprint` (SHA-256 of the plaintext), which is stable and not
 * reversible into anything chargeable. Scoped by `user_id` so two customers sharing a
 * corporate card each keep their own row.
 *
 * ## Failure posture
 *
 * Non-fatal. Card funding through the hosted Flutterwave link does not depend on this
 * table — saving the card is an addition to that flow, not a precondition for it. If this
 * migration cannot run the server should still serve, with one-tap funding unavailable,
 * so app.ts wraps it rather than letting it abort boot.
 *
 * Every statement is `IF NOT EXISTS`, so repeated startups are safe.
 */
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

  // One row per (customer, card).
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS funding_cards_user_fingerprint_idx
      ON funding_cards (user_id, token_fingerprint)
  `);

  // The picker's read path.
  await pool.query(`
    CREATE INDEX IF NOT EXISTS funding_cards_user_active_idx
      ON funding_cards (user_id, is_active, last_used_at)
  `);

  console.log("[Migration] Saved funding cards ready");
}
