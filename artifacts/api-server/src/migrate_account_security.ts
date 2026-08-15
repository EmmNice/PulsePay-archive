/**
 * Account security columns: lockout, money-out restrictions, device recognition
 * and facial verification.
 *
 * ## Why this is fatal on failure
 *
 * Every column here is read by a control that decides whether money may leave an
 * account, or whether a password is enough to get back into one. A missing column
 * does not raise a clear error at the point of use — Drizzle would build a SELECT
 * naming it and Postgres would refuse the whole query, so the *containing check*
 * fails. Depending on the call site that surfaces as a 500 or, worse, as a caught
 * exception that a fail-open branch treats as "no restriction found".
 *
 * A deployment that cannot tell whether an account is restricted must not serve
 * money routes, so this throws and `app.ts` lets it stop the boot.
 *
 * Every statement is idempotent and safe to re-run.
 */
import { pool } from "./db.js";

/**
 * `login_attempt_counters` exists to solve a specific tension.
 *
 * The product requirement is that a customer sees "3 attempts remaining" after a
 * wrong password. The security requirement is that an unauthenticated caller
 * cannot use the login endpoint to learn which email addresses have accounts.
 * Those conflict if the counter lives only on the user row, because then only a
 * real account can produce a countdown — and the countdown's presence is the
 * disclosure. That is exactly why the previous code deliberately withheld it.
 *
 * So failures are counted for every email that is tried, real or not, keyed by a
 * salted hash of the address. An unknown email gets a counter, decrements
 * identically, and "blocks" at the same threshold with the same body. The
 * response carries no signal to distinguish the two cases, and the customer still
 * gets their countdown.
 *
 * The hash is keyed with SESSION_SECRET so the table cannot be turned into an
 * offline dictionary of which addresses were tried.
 */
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
  /*
   * Facial verification attempts, append-only.
   *
   * A biometric check that decides whether an account unlocks needs the same
   * evidential trail as an admin action. Storing the score and the provider's
   * verdict — never the image — means a disputed unlock can be reviewed after the
   * fact, and a run of near-threshold successes on one account is visible as a
   * pattern rather than sitting in a log file that has since rotated.
   */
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
  // Device recognition
  { name: "known_device_hashes", definition: "text" },
  { name: "last_device_hash", definition: "text" },
  { name: "last_login_ip", definition: "text" },
  { name: "last_login_ip_prefix", definition: "text" },
  { name: "last_login_at", definition: "timestamp" },
  // Money-out restrictions
  { name: "transfer_hold_until", definition: "timestamp" },
  { name: "transfer_hold_reason", definition: "text" },
  // Facial verification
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

  /*
   * Index the two restriction columns that every debit reads.
   *
   * Partial, because the overwhelming majority of accounts have no hold and no
   * pending facial requirement — a full index would be mostly nulls and would be
   * ignored by the planner anyway.
   */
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

/**
 * Discard counters for emails nobody has tried recently.
 *
 * Rows are keyed by hashed email with no foreign key, so nothing else will ever
 * clean them up. Called from the same maintenance pass that purges expired
 * idempotency keys.
 */
export async function purgeStaleLoginCounters(olderThanDays = 30): Promise<number> {
  const result = await pool.query(
    `DELETE FROM login_attempt_counters
      WHERE updated_at < now() - ($1 || ' days')::interval
        AND (blocked_until IS NULL OR blocked_until < now())`,
    [String(olderThanDays)],
  );
  return result.rowCount ?? 0;
}
