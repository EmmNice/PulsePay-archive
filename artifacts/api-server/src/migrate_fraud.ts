/**
 * Fraud monitoring schema, and the audit immutability that was only ever claimed.
 *
 * ## Two separate problems this migration closes
 *
 * ### 1. The compliance audit log was never immutable
 *
 * `schema.ts` described `compliance_audit_logs` as "immutable — Postgres
 * DENY_AUDIT_MUTATION rule applied at boot", and `compliance.ts` repeated the
 * claim. `DENY_AUDIT_MUTATION` appeared nowhere in the codebase except those
 * comments. No rule, no trigger, no grant restriction — the table was freely
 * UPDATE-able and DELETE-able by the application's own database role.
 *
 * A regulatory audit trail that merely claims to be tamper-evident is worse than
 * one that makes no claim, because everyone downstream trusts it. Immutability is
 * enforced here by a BEFORE UPDATE OR DELETE trigger that raises an exception.
 *
 * Triggers rather than RULEs: rules rewrite the query tree and behave
 * surprisingly with RETURNING and with multi-row statements. A trigger that
 * raises is unambiguous.
 *
 * ### 2. Tables the code queries were declared nowhere
 *
 * `compliance_audit_logs`, `compliance_documents`, `users.risk_rating` and
 * `users.failed_verification_count` are all read and written by the running
 * application, and a comment in routes.ts asserted they "are all created by
 * runMigrations() in server/index.ts". They are not — no migration in the repo
 * creates any of them. They exist in the live database only because something
 * created them out of band, so a fresh environment would boot and then fail on
 * first compliance write. They are created here, idempotently.
 *
 * Every statement is IF NOT EXISTS / conditional so this is safe to re-run, which
 * is what lets it live on the boot path.
 */

import { pool } from "./db.js";

/** Tables that must never be modified after insert. */
export const APPEND_ONLY_TABLES = [
  "compliance_audit_logs",
  "fraud_alerts",
  "fraud_alert_reviews",
  // The whole value of a card-action trail is that it survives someone later
  // deciding it looks bad.
  "card_lifecycle_events",
  /*
   * The admin trails.
   *
   * `admin_audit_logs` carried the comment "Immutable — no UPDATE/DELETE allowed" in the
   * schema for as long as it existed, with no trigger behind it: a plain
   * `DELETE FROM admin_audit_logs WHERE admin_id = '…'` succeeded. The point of this
   * table is that a compromised administrator cannot erase their own tracks, and that
   * property was documented rather than enforced.
   *
   * `admin_audit_trails` is the older, overlapping trail — 50 call sites still write to
   * it — and it had the same gap.
   */
  "admin_audit_logs",
  "admin_audit_trails",
] as const;

/**
 * The migration, as data.
 *
 * Exported so the test suite executes THESE statements rather than a
 * hand-copied approximation of them. The previous immutability claim was a
 * comment with no SQL behind it; a test that asserted against its own private copy
 * of the DDL could have passed while production had no trigger at all. The only
 * way the test proves anything about production is by running production's SQL.
 */
export const FRAUD_MIGRATION_STATEMENTS: readonly string[] = [
  // ── Tables the application already assumed existed ────────────────────────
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

  // ── Business (KYB) verification ───────────────────────────────────────────
  // Defaults to INDIVIDUAL, so every existing account keeps its tier limits.
  // Only the admin approval path ever writes anything else.
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS account_type text NOT NULL DEFAULT 'INDIVIDUAL'`,

  // ── Tier 2 identity documents beyond NIN ──────────────────────────────────
  // 9PSB WaaS v3.1 §6a accepts four ID types (1 NIN, 2 Driver's Licence,
  // 3 Voter's Card, 4 International Passport) and their own reference payload
  // sends `"nin": ""`. Tier 2 nevertheless demanded an 11-digit NIN, locking out
  // every customer who holds one of the other three.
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
  // At most one open application per customer. Without this, a customer could
  // submit repeatedly and an admin could approve a stale duplicate.
  `CREATE UNIQUE INDEX IF NOT EXISTS business_verifications_one_open_idx
     ON business_verifications(user_id) WHERE status IN ('PENDING','UNDER_REVIEW')`,

  // ── Support: service levels, structured outcomes, case linking ────────────
  // There was no SLA concept at all, and closing a case required only free text —
  // so nobody could say how many cases were overdue or how many disputes ended in
  // a refund. `IF NOT EXISTS` throughout: support_tickets already exists in every
  // environment, created by migrate_support_tickets.ts.
  `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS first_response_due_at timestamp`,
  `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS resolution_due_at timestamp`,
  `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS first_responded_at timestamp`,
  `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS sla_breached_at timestamp`,
  `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS resolution_code text`,
  `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS refund_issued boolean NOT NULL DEFAULT false`,
  `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS refund_amount numeric(12,2)`,
  `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS chargeback_id integer`,
  `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS linked_ticket_id integer`,
  // The overdue queue sorts on these, and it is read on every admin page load.
  `CREATE INDEX IF NOT EXISTS idx_support_tickets_first_response_due ON support_tickets(first_response_due_at)`,
  `CREATE INDEX IF NOT EXISTS idx_support_tickets_resolution_due ON support_tickets(resolution_due_at)`,
  /*
   * Backfill deadlines for tickets that predate the SLA columns.
   *
   * Derived from each ticket's OWN created_at and priority rather than from now(),
   * so a three-day-old unanswered case shows as breached — which it is. Stamping
   * now() would have quietly reset every overdue case to on-time, hiding exactly
   * the backlog this feature exists to surface.
   *
   * Hours match SLA_TARGETS in support/sla.ts.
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
   * Backfill first_responded_at from the existing message history, so historic
   * cases that WERE answered are not reported as never-answered breaches.
   * `last_agent_reply_at` is the closest existing signal.
   */
  `UPDATE support_tickets SET first_responded_at = last_agent_reply_at
     WHERE first_responded_at IS NULL AND last_agent_reply_at IS NOT NULL`,

  // ── Card lifecycle / provider synchronisation ─────────────────────────────
  //
  // A card action is not complete when PulsePay's row changes; it is complete
  // when the issuer agrees. These columns hold the in-between, so a divergence is
  // visible instead of being silently presented to the customer as protection.
  `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS sync_status text NOT NULL DEFAULT 'CONFIRMED'`,
  `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS sync_attempts integer NOT NULL DEFAULT 0`,
  `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS sync_last_error text`,
  `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS sync_next_retry_at timestamp`,
  `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS pending_operation text`,
  `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS freeze_reason text`,
  `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS frozen_by text`,
  `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS frozen_at timestamp`,
  // The reconciler polls on these, and a full scan of every card on every run
  // would get slower exactly as the card base grows.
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

  // ── Fraud detection records ───────────────────────────────────────────────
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
   * The two admin trails.
   *
   * Created here, idempotently, for the same reason the compliance tables are: the
   * trigger below cannot be attached to a table that does not exist, and relying on a
   * Drizzle push having run first would make the immutability guarantee conditional on
   * deployment order. The column lists mirror `adminAuditLogs` and `adminAuditTrails` in
   * lib/db — `IF NOT EXISTS` means the real definition wins wherever it already exists.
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

  // ── The immutability that was previously fictional ────────────────────────
  //
  // One shared trigger function. It names the offending table and operation in the
  // error, so a developer who trips it knows which write was rejected and why
  // rather than seeing a generic constraint failure.
  `CREATE OR REPLACE FUNCTION deny_audit_mutation() RETURNS trigger AS $$
   BEGIN
     RAISE EXCEPTION
       'Table % is append-only: % is not permitted. Record a new row instead of altering history.',
       TG_TABLE_NAME, TG_OP
       USING ERRCODE = 'restrict_violation';
   END;
   $$ LANGUAGE plpgsql`,

  // DROP then CREATE so a re-run picks up a changed function, and so a
  // partially-applied earlier attempt cannot leave a stale trigger behind.
  //
  // TWO triggers per table, not one.
  //
  // A row-level BEFORE UPDATE OR DELETE trigger does NOT fire for TRUNCATE —
  // Postgres treats TRUNCATE as a DDL-ish statement operation, so a single
  // `TRUNCATE compliance_audit_logs` would have emptied the "immutable" audit
  // trail without the trigger ever running. That is precisely the statement
  // someone covering their tracks would reach for, so it needs its own
  // statement-level guard.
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
