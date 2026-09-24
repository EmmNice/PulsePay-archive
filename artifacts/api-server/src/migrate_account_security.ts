import { pool } from "./db.js";

const TABLES = [
  `
  CREATE TABLE IF NOT EXISTS login_attempt_counters (
    email_hash    text PRIMARY KEY,
    attempts      integer NOT NULL DEFAULT 0,
    blocked_until timestamptz,
    first_seen_at timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
  )
  `,
  `
  CREATE INDEX IF NOT EXISTS login_attempt_counters_updated_idx
    ON login_attempt_counters (updated_at)
  `,
  `
  CREATE TABLE IF NOT EXISTS facial_verification_attempts (
    id             serial PRIMARY KEY,
    user_id        varchar NOT NULL,
    purpose        text NOT NULL,
    method         text NOT NULL,
    provider       text NOT NULL,
    matched        boolean NOT NULL,
    confidence     numeric(5,4),
    threshold      numeric(5,4),
    failure_reason text,
    ip             text,
    created_at     timestamptz NOT NULL DEFAULT now()
  )
  `,
  `
  CREATE INDEX IF NOT EXISTS facial_verification_attempts_user_idx
    ON facial_verification_attempts (user_id, created_at)
  `,
];

const USER_COLUMNS: { name: string; definition: string }[] = [
  { name: "known_device_hashes", definition: "text" },
  { name: "last_device_hash", definition: "text" },
  { name: "last_login_ip", definition: "text" },
  { name: "last_login_ip_prefix", definition: "text" },
  { name: "last_login_at", definition: "timestamp" },
  { name: "transfer_hold_until", definition: "timestamp" },
  { name: "transfer_hold_reason", definition: "text" },
  { name: "face_template_encrypted", definition: "text" },
  { name: "face_template_object_key", definition: "text" },
  { name: "face_template_source", definition: "varchar" },
  { name: "face_template_captured_at", definition: "timestamp" },
  { name: "requires_facial_verification", definition: "boolean NOT NULL DEFAULT false" },
  { name: "facial_verified_at", definition: "timestamp" },
  { name: "facial_verification_attempts", definition: "integer NOT NULL DEFAULT 0" },
  { name: "facial_verification_blocked_until", definition: "timestamp" },
];

export async function runAccountSecurityMigration(): Promise<void> {
  for (const column of USER_COLUMNS) {
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ${column.name} ${column.definition}`);
  }

  for (const statement of TABLES) {
    await pool.query(statement);
  }

  await pool.query(`
    CREATE INDEX IF NOT EXISTS users_transfer_hold_idx
      ON users (transfer_hold_until)
      WHERE transfer_hold_until IS NOT NULL
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS users_facial_required_idx
      ON users (requires_facial_verification)
      WHERE requires_facial_verification = true
  `);

  console.log("[Migration] Account security columns ready");
}

export async function purgeStaleLoginCounters(olderThanDays = 30): Promise<number> {
  const result = await pool.query(
    `DELETE FROM login_attempt_counters
      WHERE updated_at < now() - ($1 || ' days')::interval
        AND (blocked_until IS NULL OR blocked_until < now())`,
    [String(olderThanDays)],
  );
  return result.rowCount ?? 0;
}
