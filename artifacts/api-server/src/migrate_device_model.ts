import { pool } from "./db.js";

export async function runDeviceModelMigration(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'active_sessions'`,
  );
  if (rows.length === 0) {
    console.log("[Migration] active_sessions absent — skipping device_model");
    return;
  }

  await pool.query(`ALTER TABLE active_sessions ADD COLUMN IF NOT EXISTS device_model text`);

  console.log("[Migration] active_sessions.device_model ready");
}
