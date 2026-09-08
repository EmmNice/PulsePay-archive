/**
 * The email-broadcast archive, and the customer's opt-out.
 *
 * ## WHY NON-FATAL
 *
 * Registered outside the group that refuses to boot. Nothing on a customer's money path touches
 * either object: if this migration fails, admin broadcasts are unavailable and every payment,
 * transfer, bill and card operation is unaffected. Refusing to boot over a marketing feature would
 * convert a missing admin screen into a total outage — the same trade push, email and the
 * notification broadcast columns already make.
 *
 * The one thing that must not happen on failure is a broadcast being sent that BELIEVES it honoured
 * opt-outs. `resolveAudience(..., { mailableOnly: true })` reads `broadcast_opt_out_at` directly, so
 * a missing column makes the audience query throw and the send refuses — it does not quietly mail
 * everybody. Failing closed there is why this can afford to be non-fatal here.
 *
 * ## WHY THE OPT-OUT IS NULLABLE WITH NO BACKFILL
 *
 * Null means "has not opted out", which is the correct state for every existing customer. A
 * `NOT NULL DEFAULT` would have required inventing a timestamp for people who never made the
 * choice, and any value chosen would be a fabricated consent record.
 *
 * Idempotent, so it is safe on a fresh database or one already migrated.
 */
import { sql } from "drizzle-orm";
import { db } from "./db";

export const EMAIL_BROADCAST_TABLE_SQL = [
  `CREATE TABLE IF NOT EXISTS email_broadcasts (
     id                      serial PRIMARY KEY,
     subject                 text NOT NULL,
     body_text               text NOT NULL,
     audience_filter         text NOT NULL,
     audience_description    text NOT NULL,
     status                  varchar(16) NOT NULL DEFAULT 'queued',
     recipient_count         integer NOT NULL DEFAULT 0,
     queued_count            integer NOT NULL DEFAULT 0,
     skipped_opt_out_count   integer NOT NULL DEFAULT 0,
     created_by              varchar REFERENCES users(id) ON DELETE SET NULL,
     created_by_email        text,
     last_error              text,
     created_at              timestamp NOT NULL DEFAULT now(),
     completed_at            timestamp
   )`,
  /*
   * Added separately from the CREATE for the database that already has the table from an earlier
   * deploy of this feature. `IF NOT EXISTS` on both makes the pair safe in either order.
   */
  `ALTER TABLE email_broadcasts ADD COLUMN IF NOT EXISTS skipped_opt_out_count integer NOT NULL DEFAULT 0`,
  `ALTER TABLE email_broadcasts ADD COLUMN IF NOT EXISTS created_by_email text`,
  `ALTER TABLE email_broadcasts ADD COLUMN IF NOT EXISTS last_error text`,
  `ALTER TABLE email_broadcasts ADD COLUMN IF NOT EXISTS completed_at timestamp`,
] as const;

export const EMAIL_BROADCAST_INDEXES_SQL = [
  `CREATE INDEX IF NOT EXISTS idx_email_broadcasts_created ON email_broadcasts (created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_email_broadcasts_status ON email_broadcasts (status)`,
] as const;

export const BROADCAST_OPT_OUT_SQL = [
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS broadcast_opt_out_at timestamp`,
  `COMMENT ON COLUMN users.broadcast_opt_out_at IS
     'When this customer asked to stop receiving admin broadcasts. Null means they have not. Applies to broadcasts ONLY — transactional mail (debit alerts, OTPs, resets, KYC and card decisions) is never suppressed by it.'`,
  /*
   * Partial index: the query only ever asks for rows where this IS NULL, and on a healthy customer
   * base almost every row qualifies — so an index on the opted-OUT minority is the small one, and
   * Postgres can use it to exclude them.
   */
  `CREATE INDEX IF NOT EXISTS idx_users_broadcast_opt_out
     ON users (broadcast_opt_out_at) WHERE broadcast_opt_out_at IS NOT NULL`,
] as const;

export async function runEmailBroadcastMigration(): Promise<void> {
  for (const statement of [
    ...EMAIL_BROADCAST_TABLE_SQL,
    ...EMAIL_BROADCAST_INDEXES_SQL,
    ...BROADCAST_OPT_OUT_SQL,
  ]) {
    await db.execute(sql.raw(statement));
  }
}
