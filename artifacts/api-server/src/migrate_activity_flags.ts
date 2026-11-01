/**
 * Suspicious-activity flags raised by staff (typically Support) and reviewed by Compliance or Risk.
 *
 * The lifecycle is PENDING → UNDER_REVIEW → APPROVED | REJECTED. Raising a flag never restricts an
 * account; a reviewer's decision only records the outcome. Actually blocking a customer still goes
 * through accounts.restrict and the dual-control workflow, so Support cannot restrict anyone and a
 * single reviewer cannot either.
 *
 * `activity_flags` mutates (its status moves through the lifecycle). `activity_flag_events` is the
 * append-only timeline: every transition writes one row and none is ever updated or deleted, so the
 * people being reviewed cannot rewrite how a case was handled. Every statement is idempotent, so
 * this is safe on the boot path.
 */

import { pool } from "./db.js";

export const ACTIVITY_FLAG_STATUSES = ["PENDING", "UNDER_REVIEW", "APPROVED", "REJECTED"] as const;
export type ActivityFlagStatus = (typeof ACTIVITY_FLAG_STATUSES)[number];

export const ACTIVITY_FLAG_MIGRATION_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS activity_flags (
     id                   serial PRIMARY KEY,
     reference            text NOT NULL UNIQUE,
     subject_type         text NOT NULL,
     subject_id           text NOT NULL,
     category             text NOT NULL,
     reason               text NOT NULL,
     queue                text NOT NULL,
     status               text NOT NULL DEFAULT 'PENDING',
     raised_by_staff_id   text NOT NULL,
     raised_by_name       text,
     assigned_to_staff_id text,
     assigned_to_name     text,
     reviewed_by_staff_id text,
     reviewed_by_name     text,
     outcome              text,
     review_note          text,
     created_at           timestamp NOT NULL DEFAULT now(),
     updated_at           timestamp NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS activity_flags_status_idx ON activity_flags(status)`,
  `CREATE INDEX IF NOT EXISTS activity_flags_queue_idx ON activity_flags(queue)`,
  `CREATE INDEX IF NOT EXISTS activity_flags_subject_idx ON activity_flags(subject_type, subject_id)`,
  `CREATE INDEX IF NOT EXISTS activity_flags_raised_by_idx ON activity_flags(raised_by_staff_id)`,

  `CREATE TABLE IF NOT EXISTS activity_flag_events (
     id             serial PRIMARY KEY,
     flag_id        integer NOT NULL,
     from_status    text,
     to_status      text NOT NULL,
     actor_staff_id text NOT NULL,
     actor_name     text,
     note           text,
     created_at     timestamp NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS activity_flag_events_flag_idx ON activity_flag_events(flag_id)`,

  // Append-only timeline: the same guard the audit trails use. Defined here with CREATE OR REPLACE
  // so this migration does not depend on migrate_fraud having run first.
  `CREATE OR REPLACE FUNCTION deny_audit_mutation() RETURNS trigger AS $$
   BEGIN
     RAISE EXCEPTION
       'Table % is append-only: % is not permitted. Record a new row instead of altering history.',
       TG_TABLE_NAME, TG_OP
       USING ERRCODE = 'restrict_violation';
   END;
   $$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS activity_flag_events_append_only ON activity_flag_events`,
  `CREATE TRIGGER activity_flag_events_append_only
     BEFORE UPDATE OR DELETE ON activity_flag_events
     FOR EACH ROW EXECUTE FUNCTION deny_audit_mutation()`,
  `DROP TRIGGER IF EXISTS activity_flag_events_no_truncate ON activity_flag_events`,
  `CREATE TRIGGER activity_flag_events_no_truncate
     BEFORE TRUNCATE ON activity_flag_events
     FOR EACH STATEMENT EXECUTE FUNCTION deny_audit_mutation()`,
];

export async function runActivityFlagsMigration(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const statement of ACTIVITY_FLAG_MIGRATION_STATEMENTS) {
      await client.query(statement);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
