/**
 * Columns for WebAuthn/Passkey authorisation of the transaction PIN (web).
 *
 * Same reasoning as every other `migrate_*.ts` in this codebase: there is no
 * `drizzle-kit push` in the build or start command, so this is how a schema
 * change reaches production. See `migrate_biometric_login.ts` for the
 * canonical explanation.
 *
 * Not fatal: without these columns, `webauthn.ts` finds no credential for any
 * account, registration errors, and every money-out action on web falls back
 * to the transaction PIN — which is exactly today's behaviour. Nothing about
 * money movement depends on this succeeding.
 */
import { pool } from "./db.js";

const COLUMNS: [string, string][] = [
  ["webauthn_credential_id", "text"],
  ["webauthn_public_key", "text"],
  ["webauthn_counter", "integer DEFAULT 0"],
  ["webauthn_device_label", "text"],
  ["webauthn_registered_at", "timestamp"],
];

export async function runWebauthnMigration(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'users'`,
  );
  if (rows.length === 0) {
    console.log("[Migration] users table absent — skipping WebAuthn columns");
    return;
  }

  for (const [name, definition] of COLUMNS) {
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ${name} ${definition}`);
  }

  /*
   * Redemption looks a credential up BY ITS ID, presented in the assertion the
   * browser returns — never by user id alone, because the WebAuthn ceremony
   * itself does not require the caller to know which account it belongs to
   * ahead of verification in the general case. A unique index here is the same
   * defence `migrate_biometric_login.ts` and `migrate_txn_biometric.ts` apply:
   * two accounts sharing a credential id would mean a genuine authenticator
   * collision (astronomically unlikely) or a bug that copied one account's
   * credential onto another, and this turns that into a loud constraint
   * violation instead of a silent wrong-account authorisation.
   */
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS users_webauthn_credential_id_unique_idx
       ON users (webauthn_credential_id)
     WHERE webauthn_credential_id IS NOT NULL`,
  );

  console.log("[Migration] WebAuthn/Passkey columns ready");
}
