/**
 * The table behind queued email.
 *
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * Email had no queue. Every send was an inline `await` on a request path or a
 * fire-and-forget `.catch(() => {})`, so a provider 429 during a busy hour lost
 * every KYC decision, debit alert and card notification issued in that window,
 * silently and permanently. Nothing recorded that a customer was never told.
 *
 * One table, not three. Push needs `push_receipts` because Expo answers "was it
 * delivered?" minutes to hours after accepting a message; Resend has no equivalent
 * pull-based receipt, so there is nothing to poll for and no second stage to
 * persist.
 *
 * NOT FATAL ON FAILURE
 * ─────────────────────────────────────────────────────────────────────────────
 * Registered in app.ts outside the group that refuses to boot, for the same reason
 * as push: an account that cannot send an email still holds the customer's money
 * correctly, and refusing to start would turn a missing notification into a total
 * outage. The five migrations that guard money — idempotency, fraud monitoring, card
 * encryption, the biller's uniqueness index — are a different category.
 *
 * Idempotent, so it is safe on a fresh database or one already migrated.
 */
export const EMAIL_OUTBOX_TABLE = "email_outbox";

export const CREATE_EMAIL_OUTBOX_SQL = `
  CREATE TABLE IF NOT EXISTS ${EMAIL_OUTBOX_TABLE} (
    id                  serial PRIMARY KEY,
    dedupe_key          text NOT NULL,
    user_id             varchar REFERENCES users(id) ON DELETE CASCADE,
    to_address          text NOT NULL,
    subject             text NOT NULL,
    html                text NOT NULL,
    text_body           text,
    from_address        text,
    reply_to            text,
    category            varchar(48) NOT NULL,
    status              varchar(16) NOT NULL DEFAULT 'pending',
    attempts            integer NOT NULL DEFAULT 0,
    next_attempt_at     timestamp NOT NULL DEFAULT now(),
    last_error          text,
    provider_message_id text,
    sent_at             timestamp,
    claimed_at          timestamp,
    /*
     * The email_sends row this delivers, for a campaign. NULL for ordinary transactional mail.
     *
     * This column is what lets ONE queue serve both. When it is set, the worker re-checks consent and
     * suppression at delivery time, attaches the per-recipient unsubscribe token, and counts the
     * outcome against the campaign. A second queue for campaigns was the alternative and is the
     * mistake this project has already been bitten by: two schedulers competing for the same provider quota, two
     * retry policies to keep in step, and two places to get the suppression check right.
     *
     * No REFERENCES clause, deliberately. A foreign key to email_sends would make this table's
     * creation depend on the Email module's migration having run first, and this migration guards
     * transactional mail — it must not become unable to run because a broadcast feature is missing.
     *
     * (No backticks in this comment: it sits inside a template literal, and a backtick would end the
     * string. That is not hypothetical — it broke the build once already.)
     */
    campaign_send_id    integer,
    created_at          timestamp NOT NULL DEFAULT now()
  );
`;

/**
 * Added separately from the CREATE for a database that already has the table from an earlier deploy.
 * `IF NOT EXISTS` on both makes the pair safe in either order.
 */
export const EMAIL_OUTBOX_ALTER_SQL = [
  `ALTER TABLE ${EMAIL_OUTBOX_TABLE} ADD COLUMN IF NOT EXISTS campaign_send_id integer;`,
];

export const EMAIL_OUTBOX_INDEXES_SQL = [
  /*
   * The duplicate suppression, and the reason `queueEmail` needs no read-before-write.
   * Email is the channel where a duplicate is most visible — the customer keeps both
   * copies and reasonably concludes they were charged twice.
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_email_outbox_dedupe ON ${EMAIL_OUTBOX_TABLE} (dedupe_key);`,
  // The worker's claim query: "pending and due, oldest first".
  `CREATE INDEX IF NOT EXISTS idx_email_outbox_due ON ${EMAIL_OUTBOX_TABLE} (next_attempt_at) WHERE status = 'pending';`,
  /*
   * Status alone, for the stale-claim sweep and the admin diagnostics. Not partial:
   * these read `status = 'sending'` and `status = 'sent'`, so a predicate pinned to
   * one value would leave the others unindexed.
   */
  `CREATE INDEX IF NOT EXISTS idx_email_outbox_status ON ${EMAIL_OUTBOX_TABLE} (status);`,
  /*
   * Partial, on campaign rows only. Used to find the queue rows belonging to one campaign when a
   * fan-out is resumed or a campaign is inspected; the vast majority of rows are transactional and
   * carry NULL here, so indexing them would be dead weight.
   */
  `CREATE INDEX IF NOT EXISTS idx_email_outbox_campaign_send ON ${EMAIL_OUTBOX_TABLE} (campaign_send_id) WHERE campaign_send_id IS NOT NULL;`,
];

/**
 * Create the table and its indexes.
 *
 * `./db.js` is imported lazily for the same reason as in migrate_push_devices: it
 * resolves the connection string on first import and throws when none is configured,
 * so a top-level import would mean the SQL constants above could not be read — let
 * alone asserted on — without a database.
 */
export async function runEmailOutboxMigration(): Promise<void> {
  const { pool } = await import("./db.js");
  await pool.query(CREATE_EMAIL_OUTBOX_SQL);
  for (const sql of EMAIL_OUTBOX_ALTER_SQL) await pool.query(sql);
  for (const sql of EMAIL_OUTBOX_INDEXES_SQL) await pool.query(sql);
  console.log(`[Email] ${EMAIL_OUTBOX_TABLE} ready.`);
}
