/**
 * Fraud monitoring schema, plus append-only enforcement for the audit tables.
 *
 * Creates compliance, KYB, support SLA, card sync and fraud tables and columns the application uses.
 * Audit tables are made immutable with triggers that raise on UPDATE, DELETE and TRUNCATE; triggers
 * rather than RULEs because rules behave unpredictably with RETURNING and multi-row statements.
 * Every statement is idempotent, so this runs on boot.
 */

import { pool } from "./db.js";

/** Tables that must never be modified after insert. */
export const APPEND_ONLY_TABLES = [
  "compliance_audit_logs",
  "fraud_alerts",
  "fraud_alert_reviews",
  "card_lifecycle_events",
  /*
   * Admin trails, so a compromised administrator cannot erase their own actions.
   * `admin_audit_trails` is the older trail and still has writers.
   */
  "admin_audit_logs",
  "admin_audit_trails",
] as const;

/**
 * The migration statements, exported so tests run the same SQL as production.
 */
export const FRAUD_MIGRATION_STATEMENTS: readonly string[] = [
  // Tables the application already reads and writes.
  `CREATE TABLE IF NOT EXISTS compliance_audit_logs (
     id          serial PRIMARY KEY,
     timestamp   timestamp NOT NULL DEFAULT now(),
     actor_id    text NOT NULL,
     action_type text NOT NULL,
     provider    text NOT NULL,
     payload     text NOT NULL,
     severity    text NOT NULL DEFAULT 'INFO'
   )`,
  `CREATE TABLE IF NOT EXISTS compliance_documents (
     id          serial PRIMARY KEY,
     title       text NOT NULL,
     category    text NOT NULL,
     version     text NOT NULL DEFAULT '1.0',
     file_url    text,
     uploaded_by text,
     created_at  timestamp DEFAULT now()
   )`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS risk_rating text NOT NULL DEFAULT 'LOW'`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_verification_count integer NOT NULL DEFAULT 0`,

  // Business (KYB) verification. Defaults to INDIVIDUAL so existing accounts keep their tier limits;
  // only admin approval writes anything else.
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS account_type text NOT NULL DEFAULT 'INDIVIDUAL'`,

  // Tier 2 ID documents. 9PSB WaaS v3.1 §6a accepts 1 NIN, 2 Driver's Licence, 3 Voter's Card and
  // 4 International Passport, so Tier 2 must not require a NIN.
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_id_type text`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_id_number_encrypted text`,
  `CREATE TABLE IF NOT EXISTS business_verifications (
     id                  serial PRIMARY KEY,
     user_id             varchar NOT NULL,
     business_name       text NOT NULL,
     registration_number text NOT NULL,
     tin                 text,
     business_type       text,
     incorporation_date  text,
     business_address    text,
     directors           text,
     documents           text,
     status              text NOT NULL DEFAULT 'PENDING',
     review_note         text,
     reviewed_by         text,
     reviewed_at         timestamp,
     provider_ref        text,
     provider_status     text,
     created_at          timestamp NOT NULL DEFAULT now(),
     updated_at          timestamp NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS business_verifications_user_idx ON business_verifications(user_id)`,
  `CREATE INDEX IF NOT EXISTS business_verifications_status_idx ON business_verifications(status)`,
  // At most one open application per customer, so an admin cannot approve a stale duplicate.
  `CREATE UNIQUE INDEX IF NOT EXISTS business_verifications_one_open_idx
     ON business_verifications(user_id) WHERE status IN ('PENDING','UNDER_REVIEW')`,

  // Support SLAs, structured outcomes and case linking. support_tickets is created by
  // migrate_support_tickets.ts.
  `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS first_response_due_at timestamp`,
  `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS resolution_due_at timestamp`,
  `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS first_responded_at timestamp`,
  `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS sla_breached_at timestamp`,
  `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS resolution_code text`,
  `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS refund_issued boolean NOT NULL DEFAULT false`,
  `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS refund_amount numeric(12,2)`,
  `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS chargeback_id integer`,
  `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS linked_ticket_id integer`,
  // The overdue queue sorts on these on every admin page load.
  `CREATE INDEX IF NOT EXISTS idx_support_tickets_first_response_due ON support_tickets(first_response_due_at)`,
  `CREATE INDEX IF NOT EXISTS idx_support_tickets_resolution_due ON support_tickets(resolution_due_at)`,
  /*
   * Backfill deadlines from each ticket's own created_at and priority, not now(), so old unanswered
   * cases show as breached. Hours match SLA_TARGETS in support/sla.ts.
   */
  `UPDATE support_tickets SET
     first_response_due_at = created_at + (CASE priority
       WHEN 'urgent' THEN interval '1 hour'
       WHEN 'high'   THEN interval '4 hours'
       WHEN 'low'    THEN interval '48 hours'
       ELSE               interval '24 hours' END),
     resolution_due_at = created_at + (CASE priority
       WHEN 'urgent' THEN interval '24 hours'
       WHEN 'high'   THEN interval '48 hours'
       WHEN 'low'    THEN interval '240 hours'
       ELSE               interval '120 hours' END)
   WHERE first_response_due_at IS NULL`,
  /*
   * Backfill first_responded_at from last_agent_reply_at, the closest existing signal, so answered
   * historic cases are not reported as breaches.
   */
  `UPDATE support_tickets SET first_responded_at = last_agent_reply_at
     WHERE first_responded_at IS NULL AND last_agent_reply_at IS NOT NULL`,

  // Card lifecycle and issuer sync. An action is complete only when the issuer confirms it; these
  // columns track the pending state so a divergence is visible.
  `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS sync_status text NOT NULL DEFAULT 'CONFIRMED'`,
  `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS sync_attempts integer NOT NULL DEFAULT 0`,
  `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS sync_last_error text`,
  `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS sync_next_retry_at timestamp`,
  `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS pending_operation text`,
  `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS freeze_reason text`,
  `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS frozen_by text`,
  `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS frozen_at timestamp`,
  // The reconciler polls on these.
  `CREATE INDEX IF NOT EXISTS virtual_cards_sync_status_idx ON virtual_cards(sync_status)`,
  `CREATE INDEX IF NOT EXISTS virtual_cards_sync_retry_idx ON virtual_cards(sync_next_retry_at)`,

  `CREATE TABLE IF NOT EXISTS card_lifecycle_events (
     id                serial PRIMARY KEY,
     card_id           text NOT NULL,
     user_id           varchar NOT NULL,
     action            text NOT NULL,
     actor_type        text NOT NULL,
     actor_id          text NOT NULL,
     reason            text,
     note              text,
     previous_status   text NOT NULL,
     new_status        text NOT NULL,
     provider_operation text,
     provider_outcome  text,
     provider_response text,
     sync_status       text NOT NULL,
     fraud_alert_id    integer,
     ip_address        text,
     created_at        timestamp NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS card_lifecycle_events_card_idx ON card_lifecycle_events(card_id)`,
  `CREATE INDEX IF NOT EXISTS card_lifecycle_events_user_idx ON card_lifecycle_events(user_id)`,
  `CREATE INDEX IF NOT EXISTS card_lifecycle_events_created_idx ON card_lifecycle_events(created_at)`,

  // Fraud detection records.
  `CREATE TABLE IF NOT EXISTS fraud_alerts (
     id           serial PRIMARY KEY,
     user_id      varchar NOT NULL,
     wallet_id    integer,
     action       text NOT NULL,
     amount       numeric(12,2),
     counterparty text,
     rule_codes   text NOT NULL,
     score        integer NOT NULL,
     decision     text NOT NULL,
     signals      text NOT NULL,
     ip_address   text,
     created_at   timestamp NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS fraud_alerts_user_idx ON fraud_alerts(user_id)`,
  `CREATE INDEX IF NOT EXISTS fraud_alerts_created_idx ON fraud_alerts(created_at)`,
  `CREATE INDEX IF NOT EXISTS fraud_alerts_decision_idx ON fraud_alerts(decision)`,
  `CREATE TABLE IF NOT EXISTS fraud_alert_reviews (
     id           serial PRIMARY KEY,
     alert_id     integer NOT NULL,
     admin_id     text NOT NULL,
     outcome      text NOT NULL,
     action_taken text NOT NULL DEFAULT 'NONE',
     note         text,
     created_at   timestamp NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS fraud_alert_reviews_alert_idx ON fraud_alert_reviews(alert_id)`,

  /*
   * Admin trails, created here so the triggers below can attach regardless of deployment order.
   * Columns mirror `adminAuditLogs` and `adminAuditTrails` in lib/db; an existing table wins.
   */
  `CREATE TABLE IF NOT EXISTS admin_audit_logs (
     id          serial PRIMARY KEY,
     admin_id    text NOT NULL,
     admin_email text NOT NULL,
     admin_role  text NOT NULL,
     action      text NOT NULL,
     category    text NOT NULL,
     target_id   text,
     target_type text,
     details     text,
     ip_address  text,
     user_agent  text,
     created_at  timestamp DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS admin_audit_logs_admin_idx ON admin_audit_logs(admin_id)`,
  `CREATE INDEX IF NOT EXISTS admin_audit_logs_created_idx ON admin_audit_logs(created_at)`,
  `CREATE INDEX IF NOT EXISTS admin_audit_logs_target_idx ON admin_audit_logs(target_id)`,
  `CREATE TABLE IF NOT EXISTS admin_audit_trails (
     id          serial PRIMARY KEY,
     admin_id    text NOT NULL,
     admin_email text,
     action      text NOT NULL,
     target_type text,
     target_id   text,
     details     text,
     ip_address  text,
     created_at  timestamp DEFAULT now()
   )`,

  // Shared trigger function; the error names the table and operation that was rejected.
  `CREATE OR REPLACE FUNCTION deny_audit_mutation() RETURNS trigger AS $$
   BEGIN
     RAISE EXCEPTION
       'Table % is append-only: % is not permitted. Record a new row instead of altering history.',
       TG_TABLE_NAME, TG_OP
       USING ERRCODE = 'restrict_violation';
   END;
   $$ LANGUAGE plpgsql`,

  // DROP then CREATE so a re-run picks up changes. Row-level triggers do not fire on TRUNCATE, so
  // each table also gets a statement-level TRUNCATE trigger.
  ...APPEND_ONLY_TABLES.flatMap((table) => [
    `DROP TRIGGER IF EXISTS ${table}_append_only ON ${table}`,
    `CREATE TRIGGER ${table}_append_only
       BEFORE UPDATE OR DELETE ON ${table}
       FOR EACH ROW EXECUTE FUNCTION deny_audit_mutation()`,
    `DROP TRIGGER IF EXISTS ${table}_no_truncate ON ${table}`,
    `CREATE TRIGGER ${table}_no_truncate
       BEFORE TRUNCATE ON ${table}
       FOR EACH STATEMENT EXECUTE FUNCTION deny_audit_mutation()`,
  ]),
];

export async function runFraudMigration(): Promise<{ createdTables: string[] }> {
  const client = await pool.connect();
  const createdTables: string[] = [];
  try {
    await client.query("BEGIN");

    for (const table of ["fraud_alerts", "fraud_alert_reviews"]) {
      const existed = await client.query(
        `SELECT to_regclass('public.${table}') IS NOT NULL AS present`,
      );
      if (!existed.rows[0]?.present) createdTables.push(table);
    }

    for (const statement of FRAUD_MIGRATION_STATEMENTS) {
      await client.query(statement);
    }

    await client.query("COMMIT");
    return { createdTables };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
