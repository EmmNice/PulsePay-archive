/**
 * Columns for HMAC request signing.
 *
 * ## Why this file has to exist
 *
 * Same note as every other migrate_*.ts module in this codebase: there is no
 * `drizzle-kit push` in the build or start command, so a schema change reaches
 * production exactly one way — a hand-written idempotent module here, invoked
 * from `app.ts` at boot. See `migrate_biometric_login.ts` for the canonical
 * explanation.
 *
 * ## Why failure here is NOT fatal
 *
 * Request signing is a defence-in-depth layer over the transaction-PIN gate and
 * session authentication, not a replacement for either. If these columns are
 * missing, `requestSigning.ts` finds no secret for any account, every signature
 * check is skipped, and every money-moving request proceeds exactly as it did
 * before this feature existed — PIN-gated and session-authenticated, same as
 * today. Refusing to boot the bank over an additional layer failing to install
 * would be the wrong trade.
 *
 * Every statement is `IF NOT EXISTS` and safe to re-run on every boot.
 */
import { pool } from "./db.js";

const COLUMNS: [string, string][] = [
  // AES-256-GCM ciphertext (see kyc.ts's encryptPii format: iv:authTag:ciphertext,
  // all hex) — not a hash, because HMAC verification needs the actual secret.
  ["req_signing_secret_encrypted", "text"],
  ["req_signing_secret_device_id", "text"],
  ["req_signing_secret_issued_at", "timestamp"],
];

export async function runRequestSigningMigration(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'users'`,
  );
  if (rows.length === 0) {
    console.log("[Migration] users table absent — skipping request-signing columns");
    return;
  }

  for (const [name, definition] of COLUMNS) {
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ${name} ${definition}`);
  }

  console.log("[Migration] Request-signing columns ready");
}
