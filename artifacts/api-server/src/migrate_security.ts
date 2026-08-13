import { pool } from "./db.js";

export async function runMigrations() {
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
      // 9PSB open_wallet (§3) requires gender (0=Male, 1=Female). Without this
      // column every wallet provisioning attempt threw
      // `gender "undefined" could not be mapped to a 9PSB gender code`, so no
      // customer was ever issued an account number. Nullable on purpose: it is
      // backfilled from the BVN record at identity verification, and existing
      // verified users can be re-provisioned once a value is known.
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS gender varchar",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS place_of_birth varchar",
      // Surfaces the reason a detached wallet-provisioning attempt failed, which
      // was previously only a console.warn on the server.
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS wallet_provisioning_error text",
    ];
    for (const cmd of cmds) {
      await client.query(cmd);
    }
  } finally {
    client.release();
  }
}
