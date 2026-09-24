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

export const EMAIL_OUTBOX_ALTER_SQL = [
  `ALTER TABLE ${EMAIL_OUTBOX_TABLE} ADD COLUMN IF NOT EXISTS campaign_send_id integer;`,
];

export const EMAIL_OUTBOX_INDEXES_SQL = [
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_email_outbox_dedupe ON ${EMAIL_OUTBOX_TABLE} (dedupe_key);`,
  `CREATE INDEX IF NOT EXISTS idx_email_outbox_due ON ${EMAIL_OUTBOX_TABLE} (next_attempt_at) WHERE status = 'pending';`,
  `CREATE INDEX IF NOT EXISTS idx_email_outbox_status ON ${EMAIL_OUTBOX_TABLE} (status);`,
  `CREATE INDEX IF NOT EXISTS idx_email_outbox_campaign_send ON ${EMAIL_OUTBOX_TABLE} (campaign_send_id) WHERE campaign_send_id IS NOT NULL;`,
];

export async function runEmailOutboxMigration(): Promise<void> {
  const { pool } = await import("./db.js");
  await pool.query(CREATE_EMAIL_OUTBOX_SQL);
  for (const sql of EMAIL_OUTBOX_ALTER_SQL) await pool.query(sql);
  for (const sql of EMAIL_OUTBOX_INDEXES_SQL) await pool.query(sql);
  console.log(`[Email] ${EMAIL_OUTBOX_TABLE} ready.`);
}
