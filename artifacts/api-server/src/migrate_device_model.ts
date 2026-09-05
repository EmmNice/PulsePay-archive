/**
 * `active_sessions.device_model` — the handset's own name for itself.
 *
 * ## Why this file has to exist
 *
 * Adding the column to the Drizzle schema is necessary and NOT sufficient: nothing applies
 * that schema to the production database. There is no `drizzle-kit push` in the build or
 * the start command, so schema changes reach production exactly one way in this codebase —
 * a hand-written idempotent module here, invoked from `app.ts` at boot. See
 * `migrate_biometric_login.ts` for the same note.
 *
 * Without it, Drizzle would build `INSERT INTO active_sessions (..., device_model) ...` and
 * Postgres would reject the whole statement — which matters more than it looks like it
 * should, because those inserts are the "Track active session (best-effort)" blocks in the
 * login handlers. They are wrapped in `try {} catch (_) {}`, so a missing column would not
 * break sign-in; it would silently stop recording sessions at all, and
 * "Where you're signed in" would quietly empty out.
 *
 * ## Why failure here is NOT fatal
 *
 * A session label is a display concern. If this column is missing, the insert throws inside
 * a catch that already exists, sign-in succeeds, money still moves, and the devices list is
 * stale — degraded, visible, and recoverable on the next boot. Refusing to start the bank
 * over it would be the wrong trade, so `app.ts` logs loudly and continues.
 *
 * The dangerous direction is not reachable from here: this column can only ever make a
 * label more specific. Nothing authorises anything on it.
 *
 * Every statement is `IF NOT EXISTS` and safe to re-run on every boot.
 */
import { pool } from "./db.js";

export async function runDeviceModelMigration(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'active_sessions'`,
  );
  if (rows.length === 0) {
    console.log("[Migration] active_sessions absent — skipping device_model");
    return;
  }

  /*
   * `text`, not a fixed width. The application caps the value at
   * MAX_DEVICE_MODEL_LENGTH (deviceModel.ts) and that cap belongs in one place — a
   * varchar(32) here would mean two limits for one rule, and the database's version
   * would fail the whole INSERT rather than truncating, taking the session record with
   * it. Consistent with every other short text column in this schema.
   */
  await pool.query(`ALTER TABLE active_sessions ADD COLUMN IF NOT EXISTS device_model text`);

  console.log("[Migration] active_sessions.device_model ready");
}
