/**
 * The `refresh_tokens` table, for mobile bearer authentication.
 *
 * ## Why this file has to exist
 *
 * Adding the table to the Drizzle schema is necessary and NOT sufficient: nothing
 * applies that schema to the production database. There is no `drizzle-kit push` in
 * the build or the start command, so schema changes reach production exactly one way
 * in this codebase — a hand-written idempotent module here, invoked from `app.ts` at
 * boot. See `migrate_biometric_login.ts` for the same note.
 *
 * ## Why failure here is NOT fatal
 *
 * The four fatal migrations (idempotency, fraud, card PCI, subscription uniqueness)
 * are fatal because serving money routes without them would be silently wrong. This
 * one is different in kind: if the table is missing, `POST /api/auth/token` fails and
 * the app falls back to the session cookie it uses today. That is a degraded feature,
 * not a broken ledger, and the cookie path is unaffected because it does not read
 * this table. Refusing to boot the bank over an unavailable convenience would be the
 * wrong trade, so `app.ts` logs loudly and continues.
 *
 * The one thing that must NOT happen is bearer auth appearing to work while the table
 * is absent — a refresh token nobody recorded is a credential nobody can revoke. That
 * cannot arise here: every write goes through this table, so a missing table makes
 * minting fail closed rather than fail open.
 *
 * Every statement is `IF NOT EXISTS` and safe to re-run on every boot.
 */
import { pool } from "./db.js";

export async function runRefreshTokensMigration(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'users'`,
  );
  if (rows.length === 0) {
    console.log("[Migration] users table absent — skipping refresh_tokens");
    return;
  }

  /*
   * `token_hash` is UNIQUE, and that is a correctness constraint rather than
   * housekeeping. Rotation looks a token up BY ITS HASH — it cannot look it up by
   * user id, because the whole point is that the client presents only the token.
   * Two rows sharing a hash would mean either a 32-byte CSPRNG collision
   * (impossible) or a bug that copied one account's credential onto another
   * (possible) — and in that case the lookup takes `[row]` off the front of the
   * result set, so it would refresh into whichever account Postgres happened to
   * return first. A unique index makes that a loud constraint violation instead of
   * a silent wrong-account session.
   *
   * `expires_at` is NOT NULL: a refresh token with no expiry is a permanent
   * credential, and a column that permits one invites a code path that writes it.
   *
   * ON DELETE CASCADE on user_id so closing an account takes its credentials with
   * it. A revoked user with live refresh tokens is exactly the state that lets a
   * deleted account keep banking.
   */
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

  /*
   * Added individually rather than assumed, so a database that already has an
   * earlier shape of this table converges on the current one. `CREATE TABLE IF NOT
   * EXISTS` above does nothing at all when the table exists, including when it
   * exists with fewer columns — which is how a half-migrated table survives a
   * deploy and fails at query time instead.
   */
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

  // Revocation and replay detection are both family-wide operations.
  await pool.query(
    `CREATE INDEX IF NOT EXISTS refresh_tokens_family_idx ON refresh_tokens (family_id)`,
  );
  // "Sign out everywhere", and the per-user family cap.
  await pool.query(
    `CREATE INDEX IF NOT EXISTS refresh_tokens_user_idx ON refresh_tokens (user_id)`,
  );
  // The retention sweep below, and nothing else.
  await pool.query(
    `CREATE INDEX IF NOT EXISTS refresh_tokens_expires_idx ON refresh_tokens (expires_at)`,
  );

  /*
   * Drop rows that can no longer authenticate anyone.
   *
   * Kept for 30 days past expiry rather than deleted on expiry, because a REPLAYED
   * token has to remain recognisable to be reported: if the row is gone, presenting
   * a stolen token that expired yesterday is indistinguishable from presenting
   * gibberish, and the family-revocation signal is lost. Thirty days is the same
   * window as the token lifetime, so the table holds at most two lifetimes of
   * history per family.
   */
  const swept = await pool.query(
    `DELETE FROM refresh_tokens WHERE expires_at < NOW() - INTERVAL '30 days'`,
  );
  if ((swept.rowCount ?? 0) > 0) {
    console.log(`[Migration] Swept ${swept.rowCount} expired refresh token(s)`);
  }

  console.log("[Migration] refresh_tokens ready");
}
