import { sql } from "drizzle-orm";
import { db } from "./db";
import { optionalCategoriesSqlList } from "./email/categories";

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
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_email_preferences_user_category
     ON email_preferences (user_id, category)`,
  `CREATE INDEX IF NOT EXISTS idx_email_preferences_optout
     ON email_preferences (user_id, category) WHERE subscribed = false`,
] as const;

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
  `ALTER TABLE email_campaigns ADD COLUMN IF NOT EXISTS preheader text`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_email_campaigns_idempotency
     ON email_campaigns (idempotency_key)`,
  `CREATE INDEX IF NOT EXISTS idx_email_campaigns_created ON email_campaigns (created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_email_campaigns_status ON email_campaigns (status)`,
  `CREATE INDEX IF NOT EXISTS idx_email_campaigns_workspace ON email_campaigns (workspace_id)`,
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
  `ALTER TABLE email_sends ADD COLUMN IF NOT EXISTS first_name varchar`,
  `ALTER TABLE email_sends ADD COLUMN IF NOT EXISTS last_name varchar`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_email_sends_token
     ON email_sends (unsubscribe_token)`,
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
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_inbound_emails_message_id
     ON inbound_emails (message_id) WHERE message_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_inbound_emails_created ON inbound_emails (created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_inbound_emails_from ON inbound_emails (from_address)`,
  `CREATE INDEX IF NOT EXISTS idx_inbound_emails_ticket ON inbound_emails (ticket_id)`,
  `CREATE INDEX IF NOT EXISTS idx_inbound_emails_workspace ON inbound_emails (workspace_id)`,
] as const;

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
