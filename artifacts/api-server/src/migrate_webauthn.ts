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

  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS users_webauthn_credential_id_unique_idx
       ON users (webauthn_credential_id)
     WHERE webauthn_credential_id IS NOT NULL`,
  );

  console.log("[Migration] WebAuthn/Passkey columns ready");
}
