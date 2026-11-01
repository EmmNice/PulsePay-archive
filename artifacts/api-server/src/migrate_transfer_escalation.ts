import { sql } from "drizzle-orm";

import { db } from "./db";

/**
 * `bank_transfers.stuck_escalated_at`: when the reconciler raised this transfer as stuck.
 *
 * Dedupes the `transfer_stuck_pending` alert in the database, so restarts and multiple replicas do
 * not re-raise it. A timestamp rather than a boolean records when it was first noticed; NULL means
 * never escalated. The partial index covers the not-yet-raised rows the reconciler reads.
 */
export const TRANSFER_ESCALATION_DDL: readonly string[] = [
  `ALTER TABLE bank_transfers ADD COLUMN IF NOT EXISTS stuck_escalated_at timestamp`,
  `CREATE INDEX IF NOT EXISTS bank_transfers_unescalated_pending_idx
     ON bank_transfers (status, created_at) WHERE stuck_escalated_at IS NULL`,
];

export async function runTransferEscalationMigration(): Promise<void> {
  for (const statement of TRANSFER_ESCALATION_DDL) {
    await db.execute(sql.raw(statement));
  }
  console.log("[Migrate] bank_transfers.stuck_escalated_at ready");
}
