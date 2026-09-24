import { pool } from "./db.js";

const COLUMNS: [string, string][] = [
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
