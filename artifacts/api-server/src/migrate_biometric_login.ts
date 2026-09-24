import { pool } from "./db.js";

const COLUMNS: [string, string][] = [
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

  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS users_biometric_token_hash_unique_idx
       ON users (biometric_token_hash)
     WHERE biometric_token_hash IS NOT NULL`,
  );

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
