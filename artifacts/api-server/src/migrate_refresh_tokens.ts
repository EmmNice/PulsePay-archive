import { pool } from "./db.js";

export async function runRefreshTokensMigration(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'users'`,
  );
  if (rows.length === 0) {
    console.log("[Migration] users table absent — skipping refresh_tokens");
    return;
  }

  await pool.query(
    `CREATE TABLE IF NOT EXISTS refresh_tokens (
       id                serial PRIMARY KEY,
       family_id         text NOT NULL,
       token_hash        text NOT NULL UNIQUE,
       user_id           varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       device_id         text,
       session_id        text,
       client_kind       text,
       device_info       text,
       ip_address        text,
       issued_at         timestamp DEFAULT NOW(),
       expires_at        timestamp NOT NULL,
       rotated_at        timestamp,
       replaced_by_hash  text,
       revoked_at        timestamp,
       revoked_reason    text,
       last_used_at      timestamp
     )`,
  );

  const COLUMNS: [string, string][] = [
    ["family_id", "text"],
    ["device_id", "text"],
    ["session_id", "text"],
    ["client_kind", "text"],
    ["device_info", "text"],
    ["ip_address", "text"],
    ["rotated_at", "timestamp"],
    ["replaced_by_hash", "text"],
    ["revoked_at", "timestamp"],
    ["revoked_reason", "text"],
    ["last_used_at", "timestamp"],
  ];
  for (const [name, definition] of COLUMNS) {
    await pool.query(`ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS ${name} ${definition}`);
  }

  await pool.query(
    `CREATE INDEX IF NOT EXISTS refresh_tokens_family_idx ON refresh_tokens (family_id)`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS refresh_tokens_user_idx ON refresh_tokens (user_id)`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS refresh_tokens_expires_idx ON refresh_tokens (expires_at)`,
  );

  const swept = await pool.query(
    `DELETE FROM refresh_tokens WHERE expires_at < NOW() - INTERVAL '30 days'`,
  );
  if ((swept.rowCount ?? 0) > 0) {
    console.log(`[Migration] Swept ${swept.rowCount} expired refresh token(s)`);
  }

  console.log("[Migration] refresh_tokens ready");
}
