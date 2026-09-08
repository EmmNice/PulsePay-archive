/**
 * The Email module's six tables: consent, suppression, campaigns, sends, events, inbound.
 *
 * ## WHY NON-FATAL
 *
 * Registered outside the group that refuses to boot, for the same reason
 * `migrate_email_broadcasts.ts` is: nothing on a customer's money path touches these objects. If
 * this migration fails, the admin Email screens are unavailable and every payment, transfer, bill
 * and card operation is unaffected. Refusing to boot over a broadcast feature would convert a
 * missing admin screen into a total outage.
 *
 * The one thing that must not happen on failure is a send that BELIEVES it honoured consent.
 * `resolveEmailAudience` reads `email_preferences` and `email_suppressions` directly, so a missing
 * table makes the audience query throw and the send refuses — it does not quietly mail everybody.
 * Failing closed there is what lets this be non-fatal here.
 *
 * ## WHY THE CHECK CONSTRAINTS ARE ADDED SEPARATELY, AND CONDITIONALLY
 *
 * `ALTER TABLE ... ADD CONSTRAINT` has no `IF NOT EXISTS` in PostgreSQL, so each one is guarded by
 * a `DO` block that looks in `pg_constraint` first. The alternative — swallowing the duplicate-object
 * error — would also swallow a constraint that failed to apply because existing data violates it,
 * which is precisely the case that must be loud. A pre-existing row that opts out of
 * `account_security` has to stop the migration and be looked at, not be skipped silently.
 *
 * Idempotent, so it is safe on a fresh database or one already migrated.
 */
import { sql } from "drizzle-orm";
import { db } from "./db";
import { optionalCategoriesSqlList } from "./email/categories";

/**
 * The category list, read from the code that defines it.
 *
 * Not retyped. A hand-copied list here is how a newly added optional category ends up rejected by
 * the database while the UI offers it — the insert fails and the customer's unsubscribe silently
 * does nothing. `email/categories.ts` is the single source and a test asserts the DDL matches it.
 */
const OPTIONAL_CATEGORY_LIST = optionalCategoriesSqlList();

export const EMAIL_PREFERENCES_SQL = [
  `CREATE TABLE IF NOT EXISTS email_preferences (
     id          serial PRIMARY KEY,
     user_id     varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     category    varchar(32) NOT NULL,
     subscribed  boolean NOT NULL,
     updated_at  timestamp NOT NULL DEFAULT now()
   )`,
  `COMMENT ON TABLE email_preferences IS
     'A row is a deliberate decision. NO ROW MEANS SUBSCRIBED — the default lives in email/categories.ts, not here. Never seed a row per user; a script-generated default would be indistinguishable from a real opt-out.'`,
  /*
   * The ON CONFLICT target. Unique rather than merely indexed: it is what makes a double-clicked
   * unsubscribe resolve to one row instead of two rows that contradict each other.
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_email_preferences_user_category
     ON email_preferences (user_id, category)`,
  /*
   * PARTIAL, on the opt-outs only. The anti-join asks "is there a row saying no?", so the index
   * needs only the rows that can answer yes. A `subscribed = true` row is dead weight to it.
   */
  `CREATE INDEX IF NOT EXISTS idx_email_preferences_optout
     ON email_preferences (user_id, category) WHERE subscribed = false`,
] as const;

/**
 * The constraint that makes opting out of required mail unrepresentable.
 *
 * Separate from the table creation so it also applies to a database that already has the table from
 * an earlier deploy. If this fails because a row already violates it, the migration must stop —
 * see the file header.
 */
export const EMAIL_PREFERENCES_CHECK_SQL = [
  `DO $$
   BEGIN
     IF NOT EXISTS (
       SELECT 1 FROM pg_constraint WHERE conname = 'email_preferences_category_is_optional'
     ) THEN
       ALTER TABLE email_preferences
         ADD CONSTRAINT email_preferences_category_is_optional
         CHECK (category IN (${OPTIONAL_CATEGORY_LIST}));
     END IF;
   END $$`,
] as const;

export const EMAIL_SUPPRESSIONS_SQL = [
  `CREATE TABLE IF NOT EXISTS email_suppressions (
     id          serial PRIMARY KEY,
     email       text NOT NULL,
     reason      varchar(16) NOT NULL,
     detail      text,
     created_at  timestamp NOT NULL DEFAULT now()
   )`,
  `COMMENT ON TABLE email_suppressions IS
     'Addresses that must not be mailed, whatever the preference says. Outranks consent and applies to REQUIRED categories too: there is no obligation that can be met by mailing an address that rejects us, and continuing to try damages deliverability for every other customer.'`,
  /*
   * One row per address, and the FIRST suppression wins. A later `unsubscribe` must not overwrite an
   * earlier `bounce` — the bounce is the row that explains why mail stopped arriving.
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_email_suppressions_email
     ON email_suppressions (email)`,
  `CREATE INDEX IF NOT EXISTS idx_email_suppressions_reason
     ON email_suppressions (reason)`,
  `DO $$
   BEGIN
     IF NOT EXISTS (
       SELECT 1 FROM pg_constraint WHERE conname = 'email_suppressions_reason_known'
     ) THEN
       ALTER TABLE email_suppressions
         ADD CONSTRAINT email_suppressions_reason_known
         CHECK (reason IN ('bounce', 'complaint', 'unsubscribe', 'manual'));
     END IF;
   END $$`,
] as const;

export const EMAIL_CAMPAIGNS_SQL = [
  `CREATE TABLE IF NOT EXISTS email_campaigns (
     id               serial PRIMARY KEY,
     workspace_id     varchar(64),
     scope            varchar(16) NOT NULL DEFAULT 'platform',
     category         varchar(32) NOT NULL,
     subject          text NOT NULL,
     preheader        text,
     body             text NOT NULL,
     status           varchar(16) NOT NULL DEFAULT 'draft',
     recipient_count  integer NOT NULL DEFAULT 0,
     sent_count       integer NOT NULL DEFAULT 0,
     failed_count     integer NOT NULL DEFAULT 0,
     idempotency_key  text NOT NULL,
     created_by       varchar REFERENCES users(id) ON DELETE SET NULL,
     created_by_email text,
     last_error       text,
     created_at       timestamp NOT NULL DEFAULT now(),
     completed_at     timestamp
   )`,
  /*
   * Added separately from the CREATE for a database that already has the table from the first deploy
   * of this module. `IF NOT EXISTS` on both makes the pair safe in either order.
   */
  `ALTER TABLE email_campaigns ADD COLUMN IF NOT EXISTS preheader text`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_email_campaigns_idempotency
     ON email_campaigns (idempotency_key)`,
  `CREATE INDEX IF NOT EXISTS idx_email_campaigns_created ON email_campaigns (created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_email_campaigns_status ON email_campaigns (status)`,
  `CREATE INDEX IF NOT EXISTS idx_email_campaigns_workspace ON email_campaigns (workspace_id)`,
  /*
   * The attribution constraint. `workspace_id` nullable alone cannot distinguish "deliberately
   * platform-wide" from "tenant send that lost its workspace", and a tenant query filtering
   * `workspace_id = $1` would silently stop returning the latter. Tying the two columns together
   * makes a tenant send with no workspace unrepresentable, and keeps platform rows out of every
   * tenant-scoped result because they have no workspace to match.
   */
  `DO $$
   BEGIN
     IF NOT EXISTS (
       SELECT 1 FROM pg_constraint WHERE conname = 'email_campaigns_workspace_matches_scope'
     ) THEN
       ALTER TABLE email_campaigns
         ADD CONSTRAINT email_campaigns_workspace_matches_scope
         CHECK (
           (scope = 'platform' AND workspace_id IS NULL)
           OR (scope = 'tenant' AND workspace_id IS NOT NULL)
         );
     END IF;
   END $$`,
] as const;

export const EMAIL_SENDS_SQL = [
  `CREATE TABLE IF NOT EXISTS email_sends (
     id                  serial PRIMARY KEY,
     campaign_id         integer NOT NULL REFERENCES email_campaigns(id) ON DELETE CASCADE,
     user_id             varchar REFERENCES users(id) ON DELETE CASCADE,
     email               text NOT NULL,
     first_name          varchar,
     last_name           varchar,
     provider_message_id text,
     unsubscribe_token   text NOT NULL,
     status              varchar(16) NOT NULL DEFAULT 'queued',
     skip_reason         text,
     sent_at             timestamp,
     created_at          timestamp NOT NULL DEFAULT now()
   )`,
  /*
   * Per-recipient, not per-campaign. The token is the only credential in a one-click unsubscribe —
   * it has to work without a session — so a token shared across a campaign would let anyone holding
   * one unsubscribe anybody.
   */
  // Additive, for a database that already has the table from the first deploy of this module.
  `ALTER TABLE email_sends ADD COLUMN IF NOT EXISTS first_name varchar`,
  `ALTER TABLE email_sends ADD COLUMN IF NOT EXISTS last_name varchar`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_email_sends_token
     ON email_sends (unsubscribe_token)`,
  /*
   * One row per person per campaign: the fan-out's idempotency guarantee. A re-run of a fan-out that
   * died halfway conflicts here and does nothing for recipients it already enqueued, so finishing a
   * partial campaign needs no bookkeeping about where it stopped.
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_email_sends_campaign_user
     ON email_sends (campaign_id, user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_email_sends_campaign ON email_sends (campaign_id)`,
  `CREATE INDEX IF NOT EXISTS idx_email_sends_email ON email_sends (email)`,
] as const;

export const EMAIL_EVENTS_SQL = [
  `CREATE TABLE IF NOT EXISTS email_events (
     id                serial PRIMARY KEY,
     workspace_id      varchar(64),
     send_id           integer NOT NULL REFERENCES email_sends(id) ON DELETE CASCADE,
     event_type        varchar(16) NOT NULL,
     detail            text,
     provider_event_id text,
     created_at        timestamp NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_email_events_send ON email_events (send_id)`,
  `CREATE INDEX IF NOT EXISTS idx_email_events_type ON email_events (event_type)`,
  `CREATE INDEX IF NOT EXISTS idx_email_events_workspace ON email_events (workspace_id)`,
  /*
   * Partial unique: a redelivered webhook must not append a second identical event and inflate an
   * open count. Partial because providers that supply no event id still need their events stored.
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_email_events_provider_event
     ON email_events (provider_event_id) WHERE provider_event_id IS NOT NULL`,
  `DO $$
   BEGIN
     IF NOT EXISTS (
       SELECT 1 FROM pg_constraint WHERE conname = 'email_events_type_known'
     ) THEN
       ALTER TABLE email_events
         ADD CONSTRAINT email_events_type_known
         CHECK (event_type IN ('open', 'click', 'bounce', 'complaint', 'delivered'));
     END IF;
   END $$`,
] as const;

/**
 * `email_outbox.campaign_send_id` lives in `migrate_email_outbox.ts`, NOT here.
 *
 * It is a column on the outbox's own table, so it belongs to the outbox's own migration — which also
 * means `outbox.test.ts`, which applies that migration's real SQL rather than a retyped copy, gets it
 * automatically. Declaring it in both files would be two sources of truth for one column, and the
 * copy that drifted would be the one nothing ran.
 *
 * Only the COMMENT is here, because it documents the campaign feature rather than the queue.
 */
export const EMAIL_OUTBOX_CAMPAIGN_SQL = [
  `COMMENT ON COLUMN email_outbox.campaign_send_id IS
     'The email_sends row this delivers, for a campaign. NULL for ordinary transactional mail. When set, the worker re-checks consent and suppression at delivery time and counts the outcome against the campaign.'`,
] as const;

export const INBOUND_EMAILS_SQL = [
  `CREATE TABLE IF NOT EXISTS inbound_emails (
     id               serial PRIMARY KEY,
     workspace_id     varchar(64),
     message_id       text,
     in_reply_to      text,
     "references"     text,
     from_address     text NOT NULL,
     to_addresses     jsonb NOT NULL DEFAULT '[]'::jsonb,
     cc_addresses     jsonb NOT NULL DEFAULT '[]'::jsonb,
     subject          text,
     text_body        text,
     html_body        text,
     has_attachments  boolean NOT NULL DEFAULT false,
     conversation_id  varchar(64),
     ticket_id        integer,
     threaded_by      varchar(24),
     processed_at     timestamp,
     processing_error text,
     created_at       timestamp NOT NULL DEFAULT now()
   )`,
  `COMMENT ON COLUMN inbound_emails.text_body IS
     'NULL means the message genuinely had no text body. NEVER write a placeholder here: a row reading "(could not parse)" is indistinguishable from a customer who sent that text.'`,
  /*
   * The ingestion idempotency key. Providers retry webhooks, and a retry must not append a second
   * copy of a customer's reply. Partial because a malformed message may genuinely carry no
   * Message-ID, and refusing those would drop real customer mail.
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_inbound_emails_message_id
     ON inbound_emails (message_id) WHERE message_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_inbound_emails_created ON inbound_emails (created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_inbound_emails_from ON inbound_emails (from_address)`,
  `CREATE INDEX IF NOT EXISTS idx_inbound_emails_ticket ON inbound_emails (ticket_id)`,
  `CREATE INDEX IF NOT EXISTS idx_inbound_emails_workspace ON inbound_emails (workspace_id)`,
] as const;

/** Every statement, in dependency order. Exported so a test can apply the real DDL. */
export const EMAIL_MODULE_SQL = [
  ...EMAIL_PREFERENCES_SQL,
  ...EMAIL_PREFERENCES_CHECK_SQL,
  ...EMAIL_SUPPRESSIONS_SQL,
  ...EMAIL_CAMPAIGNS_SQL,
  ...EMAIL_SENDS_SQL,
  ...EMAIL_EVENTS_SQL,
  ...EMAIL_OUTBOX_CAMPAIGN_SQL,
  ...INBOUND_EMAILS_SQL,
] as const;

export async function runEmailModuleMigration(): Promise<void> {
  for (const statement of EMAIL_MODULE_SQL) {
    await db.execute(sql.raw(statement));
  }
}
