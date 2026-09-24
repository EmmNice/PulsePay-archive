import { pool } from "./db.js";

const COLUMNS: [string, string][] = [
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

  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS users_txn_biometric_token_hash_unique_idx
       ON users (txn_biometric_token_hash)
     WHERE txn_biometric_token_hash IS NOT NULL`,
  );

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
