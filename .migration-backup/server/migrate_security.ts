import { pool } from "./db.js";

async function run() {
  const client = await pool.connect();
  try {
    const cmds = [
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS transfer_pin_hash varchar",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS pin_attempts integer NOT NULL DEFAULT 0",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS account_locked_until timestamp",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS is_manually_locked boolean NOT NULL DEFAULT false",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS forces_pin_reset boolean NOT NULL DEFAULT false",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS password_attempts integer NOT NULL DEFAULT 0",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS is_login_blocked boolean NOT NULL DEFAULT false",
    ];
    for (const cmd of cmds) {
      await client.query(cmd);
      console.log("OK:", cmd.slice(0, 70));
    }
    console.log("Migration complete.");
  } finally {
    client.release();
    process.exit(0);
  }
}
run().catch(e => { console.error(e); process.exit(1); });
