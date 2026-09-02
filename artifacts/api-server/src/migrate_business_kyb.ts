/**
 * The customer-supplied fields 9PSB require for corporate onboarding.
 *
 * WHY THESE COLUMNS
 * ─────────────────────────────────────────────────────────────────────────────
 * `corporates/submit` marks `email`, `phoneNo`, `industrialSector`,
 * `contactPersonFirstName` and `contactPersonLastName` mandatory. Before this,
 * the admin submit route read all five from its own request body with `?? ""`
 * fallbacks — so an admin who did not type them sent empty strings for mandatory
 * fields, and 9PSB answer that with a generic "Validation failed" that names no
 * field at all. The application would sit rejected with nothing to act on.
 *
 * The customer is the only person who knows their own trading email, switchboard
 * number, sector, and who the contact person is. So they are collected at
 * application time and stored here.
 *
 * WHY THIS IS A MIGRATION
 * ─────────────────────────────────────────────────────────────────────────────
 * Deploys do not run `drizzle-kit push`. A column that exists only in
 * `lib/db/src/schema/schema.ts` does not exist in production, and the first
 * business application would fail on `column "business_email" does not exist`
 * from inside the submit route.
 *
 * `ADD COLUMN IF NOT EXISTS` and all nullable, so this is safe to run on every
 * boot and safe on a table that already holds rows. Requiring them is done at
 * the route, where a customer can still be told which field is missing — a NOT
 * NULL constraint here would instead reject the write with a Postgres error.
 */
import { pool } from "./db.js";

export function businessKybCommands(): string[] {
  return [
    `ALTER TABLE business_verifications ADD COLUMN IF NOT EXISTS business_email text;`,
    `ALTER TABLE business_verifications ADD COLUMN IF NOT EXISTS business_phone text;`,
    `ALTER TABLE business_verifications ADD COLUMN IF NOT EXISTS industrial_sector text;`,
    `ALTER TABLE business_verifications ADD COLUMN IF NOT EXISTS contact_person_first_name text;`,
    `ALTER TABLE business_verifications ADD COLUMN IF NOT EXISTS contact_person_last_name text;`,
  ];
}

export async function runBusinessKybMigration(): Promise<void> {
  for (const sql of businessKybCommands()) {
    await pool.query(sql);
  }
}
