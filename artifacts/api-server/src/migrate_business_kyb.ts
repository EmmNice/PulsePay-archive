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
