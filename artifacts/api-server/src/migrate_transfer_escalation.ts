import { sql } from "drizzle-orm";

import { db } from "./db";

/**
 * `bank_transfers.stuck_escalated_at` — when the reconciler raised this transfer as stuck.
 *
 * The dedupe for the `transfer_stuck_pending` alert used to be a `new Set<number>()` living in the
 * reconciler's closure. Process-local state cannot do this job: every deploy and every crash
 * emptied it, so the following pass re-raised a `high` severity event for every transfer still
 * pending — including ones an admin was already working — and two replicas could not coordinate
 * with each other at all.
 *
 * A nullable timestamp, deliberately, rather than a boolean: "when did we first notice" is the
 * question an operator asks when a customer's money is in limbo, and NULL is an honest "never
 * escalated" rather than a default that drifts.
 *
 * The partial index is what the reconciler actually reads — it only ever asks for rows it has NOT
 * yet raised, so indexing the escalated ones would be dead weight on the hot path.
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
