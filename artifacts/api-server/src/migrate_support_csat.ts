import { pool } from "./db.js";

export function supportCsatCommands(): string[] {
  return [
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS satisfaction_resolved boolean;`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS satisfaction_at timestamp;`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS satisfaction_comment text;`,
    `CREATE INDEX IF NOT EXISTS support_tickets_unresolved_csat_idx
       ON support_tickets (satisfaction_at)
       WHERE satisfaction_resolved = FALSE;`,
  ];
}

export async function runSupportCsatMigration(): Promise<void> {
  for (const sql of supportCsatCommands()) {
    await pool.query(sql);
  }
}
