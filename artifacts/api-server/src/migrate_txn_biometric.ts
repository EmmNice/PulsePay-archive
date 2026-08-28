/**
 * Columns for biometric authorisation of the transaction PIN.
 *
 * ## Why this file has to exist
 *
 * Adding columns to the Drizzle schema is necessary and not sufficient: nothing in
 * this codebase applies that schema to the production database. There is no
 * `drizzle-kit push` in the build or the start command, so a schema change reaches
 * production exactly one way — a hand-written idempotent module here, called from
 * `app.ts` at boot. Same note as `migrate_biometric_login.ts` and
 * `migrate_referral_cash.ts`.
 *
 * Without it, enrolment would build `UPDATE users SET txn_biometric_token_hash =
 * ...`, Postgres would reject the statement, and the feature would look
 * implemented while never working.
 *
 * ## Why failure here is NOT fatal
 *
 * Biometric authorisation is a shortcut to the transaction PIN, not a replacement
 * for it. If these columns are missing, enrolment errors, `pinGate.ts` finds no
 * grant, and every money-out action asks for the 4-digit PIN — which is what
 * happens today. Refusing to boot the bank over a convenience would be the wrong
 * trade, so `app.ts` logs loudly and continues.
 *
 * Every statement is `IF NOT EXISTS` and safe on every boot.
 */
import { pool } from "./db.js";

const COLUMNS: [string, string][] = [
  // SHA-256 hex digest — 64 characters — never the token. `text` for consistency
  // with the other hash columns in this schema.
  ["txn_biometric_token_hash", "text"],
  ["txn_biometric_token_device_id", "text"],
  ["txn_biometric_token_expires_at", "timestamp"],
  ["txn_biometric_token_issued_at", "timestamp"],
];

export async function runTxnBiometricMigration(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'users'`,
  );
  if (rows.length === 0) {
    console.log("[Migration] users table absent — skipping biometric PIN columns");
    return;
  }

  for (const [name, definition] of COLUMNS) {
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ${name} ${definition}`);
  }

  /*
   * Redemption looks a token up BY ITS HASH. It cannot look it up by user id —
   * the client presents only the token and its device, which is the property that
   * stops a stolen session being enough. Without this index that is a sequential
   * scan of the users table before every biometric payment.
   *
   * UNIQUE, not merely indexed. Two accounts sharing a hash would mean either a
   * 32-byte CSPRNG collision (impossible) or a bug that copied one account's
   * credential onto another (possible) — and `redeemTxnBiometricToken` takes
   * `[row]` off the front of the result, so it would hand a PAYMENT grant for
   * whichever row Postgres returned first. A unique index turns that into a loud
   * constraint violation instead of a silent debit against the wrong wallet.
   *
   * Partial, because NULL is the normal state for anyone not enrolled and NULLs
   * are not comparable for uniqueness anyway.
   */
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS users_txn_biometric_token_hash_unique_idx
       ON users (txn_biometric_token_hash)
     WHERE txn_biometric_token_hash IS NOT NULL`,
  );

  /*
   * Clear anything already expired.
   *
   * `redeemTxnBiometricToken` refuses an expired token anyway, so this is hygiene:
   * it keeps the security screen honest for a customer who comes back after two
   * months, and stops dead payment credentials accumulating in the table.
   */
  const cleared = await pool.query(
    `UPDATE users
        SET txn_biometric_token_hash = NULL,
            txn_biometric_token_device_id = NULL,
            txn_biometric_token_expires_at = NULL,
            txn_biometric_token_issued_at = NULL
      WHERE txn_biometric_token_hash IS NOT NULL
        AND txn_biometric_token_expires_at IS NOT NULL
        AND txn_biometric_token_expires_at <= NOW()`,
  );
  if ((cleared.rowCount ?? 0) > 0) {
    console.log(`[Migration] Cleared ${cleared.rowCount} expired biometric PIN token(s)`);
  }

  console.log("[Migration] Biometric transaction-PIN columns ready");
}
