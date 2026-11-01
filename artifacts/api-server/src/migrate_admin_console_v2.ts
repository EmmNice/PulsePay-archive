import { pool } from "./db.js";
import { stepUpTableCommands } from "./staff/stepUp.js";
import { homeContentTableCommands } from "./content/homeContent.js";

/*
 * Admin console v2 columns and tables. Every statement is idempotent. Adds the staff name and staff
 * ID to audit lines, marks manually set risk ratings so the automatic recalculation leaves them
 * alone, adds the home-screen content table ("The Latest" cards, images in S3) and the step-up
 * grant and code tables.
 */
export function adminConsoleV2Commands(): string[] {
  return [
    `ALTER TABLE admin_audit_logs ADD COLUMN IF NOT EXISTS admin_name text;`,
    `ALTER TABLE admin_audit_trails ADD COLUMN IF NOT EXISTS admin_staff_id text;`,
    `ALTER TABLE admin_audit_trails ADD COLUMN IF NOT EXISTS admin_name text;`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS risk_rating_source text;`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS risk_rating_set_by text;`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS risk_rating_set_at timestamp;`,
    ...homeContentTableCommands(),
    ...stepUpTableCommands(),
  ];
}

export async function runAdminConsoleV2Migration(): Promise<void> {
  for (const sql of adminConsoleV2Commands()) await pool.query(sql);
}
