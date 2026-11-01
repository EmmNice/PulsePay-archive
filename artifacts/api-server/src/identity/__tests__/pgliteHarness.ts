import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

import { IDENTITY_VAULT_DDL } from "../../migrate_identity_vault";

/**
 * Shared PGlite (in-process Postgres) harness for the identity suites. Creates the real identity
 * DDL, including the partial unique index and the append-only trigger, plus the subset of `users`
 * the identity code reads.
 */
export async function createIdentityTestDb() {
  process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
  const schema = await import("@workspace/db");
  const client = new PGlite();
  const db = drizzle(client, { schema });
  await client.exec(`
    CREATE TABLE users (
      id varchar PRIMARY KEY,
      email varchar, first_name varchar, last_name varchar, phone varchar,
      kyc_tier integer DEFAULT 0,
      identity_status varchar,
      kyc_rejection_reason text,
      bvn_verified boolean DEFAULT false,
      nin_verified boolean DEFAULT false,
      bvn_encrypted text, nin_encrypted text, kyc_id_type varchar,
      is_suspended boolean NOT NULL DEFAULT false,
      deletion_state varchar NOT NULL DEFAULT 'ACTIVE',
      face_template_encrypted text, face_template_object_key text,
      face_template_source varchar, face_template_captured_at timestamp,
      updated_at timestamp DEFAULT now()
    );
  `);
  // The email queue (customer notices, e.g. "a face was enrolled on your account").
  await client.exec(`
    CREATE TABLE email_outbox (
      id serial PRIMARY KEY, dedupe_key text NOT NULL UNIQUE, user_id varchar, to_address text NOT NULL,
      subject text NOT NULL, html text NOT NULL, text_body text, from_address text, reply_to text,
      category varchar(48) NOT NULL, status varchar(16) NOT NULL DEFAULT 'pending',
      attempts integer NOT NULL DEFAULT 0, next_attempt_at timestamp NOT NULL DEFAULT now(),
      last_error text, provider_message_id text, sent_at timestamp, claimed_at timestamp,
      campaign_send_id integer, created_at timestamp NOT NULL DEFAULT now()
    );
  `);
  // The existing onboarding table a BVN submission lives in (read by the legacy backfill).
  await client.exec(`
    CREATE TABLE identity_verification_sessions (
      user_id varchar PRIMARY KEY, transaction_ref varchar NOT NULL, provider_reference varchar,
      attempt_version integer NOT NULL DEFAULT 1, status varchar NOT NULL, bvn_encrypted text,
      date_of_birth_encrypted text, phone_encrypted text, gender varchar, masked_phone varchar,
      expires_at timestamp NOT NULL DEFAULT now(), retry_after timestamp, last_error_code varchar,
      created_at timestamp NOT NULL DEFAULT now(), updated_at timestamp NOT NULL DEFAULT now()
    );
  `);
  for (const stmt of IDENTITY_VAULT_DDL) await client.exec(stmt);
  return { client, db };
}

export const IDENTITY_TABLES = [
  "identity_records",
  "identity_verification_events",
  "biometric_consents",
  "facial_enrollments",
  "facial_verification_sessions",
  "identity_correction_requests",
  "identity_submission_snapshots",
];

export async function truncateIdentity(client: PGlite): Promise<void> {
  await client.exec(`DELETE FROM users; DELETE FROM identity_verification_sessions; DELETE FROM email_outbox;`);
  for (const t of IDENTITY_TABLES) await client.exec(`DELETE FROM ${t};`);
  await client.exec(`
    BEGIN;
    SELECT set_config('identity.retention_purge', 'on', true);
    DELETE FROM identity_access_logs;
    COMMIT;
  `);
}

/** Every value stored in every identity table, as one string, for checking whether a number appears anywhere. */
export async function dumpIdentityTables(client: PGlite): Promise<string> {
  const parts: string[] = [];
  for (const t of [...IDENTITY_TABLES, "identity_access_logs"]) {
    const { rows } = await client.query(`SELECT * FROM ${t}`);
    parts.push(JSON.stringify(rows));
  }
  return parts.join("\n");
}
