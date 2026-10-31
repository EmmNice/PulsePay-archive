import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

import { IDENTITY_VAULT_DDL } from "../../migrate_identity_vault";

/**
 * Shared PGlite (in-process Postgres) harness for the identity suites. Creates the real identity
 * DDL — including the partial unique index and the append-only trigger — plus the subset of `users`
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
      bvn_verified boolean DEFAULT false,
      nin_verified boolean DEFAULT false,
      bvn_encrypted text, nin_encrypted text,
      is_suspended boolean NOT NULL DEFAULT false,
      deletion_state varchar NOT NULL DEFAULT 'ACTIVE',
      face_template_encrypted text, face_template_object_key text,
      face_template_source varchar, face_template_captured_at timestamp,
      updated_at timestamp DEFAULT now()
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
];

export async function truncateIdentity(client: PGlite): Promise<void> {
  await client.exec(`DELETE FROM users;`);
  for (const t of IDENTITY_TABLES) await client.exec(`DELETE FROM ${t};`);
  await client.exec(`
    BEGIN;
    SELECT set_config('identity.retention_purge', 'on', true);
    DELETE FROM identity_access_logs;
    COMMIT;
  `);
}

/** Every value stored in every identity table, as one string — for "is this number anywhere?" checks. */
export async function dumpIdentityTables(client: PGlite): Promise<string> {
  const parts: string[] = [];
  for (const t of [...IDENTITY_TABLES, "identity_access_logs"]) {
    const { rows } = await client.query(`SELECT * FROM ${t}`);
    parts.push(JSON.stringify(rows));
  }
  return parts.join("\n");
}
