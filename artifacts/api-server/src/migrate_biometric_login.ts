/**
 * Columns for biometric quick sign-in.
 *
 * ## Why this file has to exist
 *
 * Adding the columns to the Drizzle schema is necessary and NOT sufficient:
 * nothing applies that schema to the production database. There is no
 * `drizzle-kit push` in the build or the start command, so schema changes reach
 * production exactly one way in this codebase — a hand-written idempotent module
 * here, invoked from `app.ts` at boot. See `migrate_referral_cash.ts` for the
 * same note.
 *
 * Without this, Drizzle would build `UPDATE users SET biometric_token_hash = ...`
 * and Postgres would reject the whole statement, so enrolment would fail and
 * quick sign-in would never work while looking implemented.
 *
 * ## Why failure here is NOT fatal
 *
 * Quick sign-in is a convenience over the password, not a control that money
 * movement depends on. If these columns are missing, enrolment errors and
 * customers use their password — which is what they do today. Refusing to boot
 * the bank over it would be the wrong trade, so `app.ts` logs loudly and
 * continues.
 *
 * Every statement is `IF NOT EXISTS` and safe to re-run on every boot.
 */
import { pool } from "./db.js";

const COLUMNS: [string, string][] = [
  /*
   * The token is stored as a SHA-256 hex digest — 64 characters — never as the
   * token itself. `text` rather than a fixed width for consistency with the other
   * hash columns in this schema.
   */
  ["biometric_token_hash", "text"],
  ["biometric_token_device_id", "text"],
  ["biometric_token_expires_at", "timestamp"],
  ["biometric_token_issued_at", "timestamp"],
];

export async function runBiometricLoginMigration(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'users'`,
  );
  if (rows.length === 0) {
    console.log("[Migration] users table absent — skipping biometric quick sign-in columns");
    return;
  }

  for (const [name, definition] of COLUMNS) {
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ${name} ${definition}`);
  }

  /*
   * Redemption looks a token up BY ITS HASH — it cannot look it up by user id,
   * because the whole point is that the client presents only the token and its
   * device, never a user id. Without an index that is a sequential scan of the
   * users table on every quick sign-in.
   *
   * UNIQUE, not merely indexed. Two accounts sharing a token hash would mean a
   * 32-byte CSPRNG collision (impossible) or a bug that copied one account's
   * credential onto another (possible) — and in that case `redeemBiometricToken`
   * takes `[row]` off the front of the result set, so it would sign the caller
   * into whichever row Postgres happened to return first. A unique index makes
   * that a loud constraint violation instead of a silent wrong-account login.
   *
   * Partial, because NULL is the normal state for anyone not enrolled and NULLs
   * are not comparable for uniqueness anyway.
   */
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS users_biometric_token_hash_unique_idx
       ON users (biometric_token_hash)
     WHERE biometric_token_hash IS NOT NULL`,
  );

  /*
   * Clear any token whose expiry has already passed.
   *
   * `redeemBiometricToken` refuses an expired token anyway, so this is hygiene
   * rather than enforcement: it keeps the settings screen honest for a customer
   * who enrolled, left the app for four months and came back, and it stops dead
   * credentials accumulating in the table.
   */
  const cleared = await pool.query(
    `UPDATE users
        SET biometric_token_hash = NULL,
            biometric_token_device_id = NULL,
            biometric_token_expires_at = NULL,
            biometric_token_issued_at = NULL
      WHERE biometric_token_hash IS NOT NULL
        AND biometric_token_expires_at IS NOT NULL
        AND biometric_token_expires_at <= NOW()`,
  );
  if ((cleared.rowCount ?? 0) > 0) {
    console.log(`[Migration] Cleared ${cleared.rowCount} expired biometric sign-in token(s)`);
  }

  console.log("[Migration] Biometric quick sign-in columns ready");
}
