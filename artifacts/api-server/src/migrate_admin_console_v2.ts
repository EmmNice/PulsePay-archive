import { pool } from "./db.js";
import { stepUpTableCommands } from "./staff/stepUp.js";
import { homeContentTableCommands } from "./content/homeContent.js";

/*
 * Columns for the admin console changes of 31 October 2026. Every statement is idempotent.
 *
 *   - audit lines carry the staff member's NAME and STAFF ID (they recorded neither);
 *   - a risk rating set by a person is marked as such, so the automatic recalculation stops
 *     silently replacing it;
 *   - home-screen content ("The Latest" cards) gets its own ordered, scheduled table, with images
 *     stored in S3 rather than as base64 inside a row;
 *   - step-up confirmation grants and codes for sensitive console actions.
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
