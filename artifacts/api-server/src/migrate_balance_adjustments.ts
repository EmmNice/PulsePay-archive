import { sql } from "drizzle-orm";

import { db } from "./db";

/**
 * The manual balance adjustment workflow, and the test-actor marker it depends on.
 *
 * Records a reviewed decision: who asked, why, on what evidence, who decided, whether a rule was
 * overridden, and which ledger entry resulted. `users.is_test_actor` is added here because only this
 * workflow reads it, and the test-actor guard does not work without it.
 */
export const BALANCE_ADJUSTMENT_DDL: readonly string[] = [
  /*
   * Two markers for two identities: `staff_accounts` is the administrator acting, `users` is the
   * customer whose balance would move. A test actor may only adjust a test customer.
   */
  `ALTER TABLE staff_accounts ADD COLUMN IF NOT EXISTS is_test_actor boolean NOT NULL DEFAULT false`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_test_actor boolean NOT NULL DEFAULT false`,

  `CREATE TABLE IF NOT EXISTS balance_adjustment_requests (
     id                      serial PRIMARY KEY,
     user_id                 varchar NOT NULL REFERENCES users(id),
     wallet_id               integer,
     direction               text NOT NULL,
     amount                  numeric(14,2) NOT NULL,
     reason                  text NOT NULL,
     evidence                text NOT NULL,
     source_transaction_id   integer,
     state                   text NOT NULL DEFAULT 'PENDING',
     requested_by            varchar NOT NULL,
     requested_by_email      text,
     requested_at            timestamp NOT NULL DEFAULT now(),
     request_ip              text,
     decided_by              varchar,
     decided_by_email        text,
     decided_at              timestamp,
     rejection_reason        text,
     override_used           boolean NOT NULL DEFAULT false,
     override_kinds          text,
     executed_transaction_id integer,
     executed_at             timestamp,
     simulated               boolean NOT NULL DEFAULT false,
     expires_at              timestamp NOT NULL
   )`,

  /*
   * The amount is a magnitude and the direction carries the sign, so reports agree with the ledger.
   */
  `ALTER TABLE balance_adjustment_requests
     DROP CONSTRAINT IF EXISTS balance_adjustment_requests_amount_positive`,
  `ALTER TABLE balance_adjustment_requests
     ADD CONSTRAINT balance_adjustment_requests_amount_positive
     CHECK (amount > 0)`,

  `ALTER TABLE balance_adjustment_requests
     DROP CONSTRAINT IF EXISTS balance_adjustment_requests_direction_known`,
  `ALTER TABLE balance_adjustment_requests
     ADD CONSTRAINT balance_adjustment_requests_direction_known
     CHECK (direction IN ('CREDIT','DEBIT'))`,

  `ALTER TABLE balance_adjustment_requests
     DROP CONSTRAINT IF EXISTS balance_adjustment_requests_state_known`,
  `ALTER TABLE balance_adjustment_requests
     ADD CONSTRAINT balance_adjustment_requests_state_known
     CHECK (state IN ('PENDING','EXECUTED','REJECTED','EXPIRED'))`,

  /*
   * An executed row must name the ledger entry it produced and when. A simulated run is exempt
   * because it moves no money.
   */
  `ALTER TABLE balance_adjustment_requests
     DROP CONSTRAINT IF EXISTS balance_adjustment_requests_executed_is_complete`,
  `ALTER TABLE balance_adjustment_requests
     ADD CONSTRAINT balance_adjustment_requests_executed_is_complete
     CHECK (
       state <> 'EXECUTED'
       OR (decided_by IS NOT NULL AND executed_at IS NOT NULL
           AND (simulated = true OR executed_transaction_id IS NOT NULL))
     )`,

  /* A rejection must record who decided it. */
  `ALTER TABLE balance_adjustment_requests
     DROP CONSTRAINT IF EXISTS balance_adjustment_requests_rejected_is_attributed`,
  `ALTER TABLE balance_adjustment_requests
     ADD CONSTRAINT balance_adjustment_requests_rejected_is_attributed
     CHECK (state <> 'REJECTED' OR decided_by IS NOT NULL)`,

  `CREATE INDEX IF NOT EXISTS balance_adjustment_requests_state_idx
     ON balance_adjustment_requests (state, requested_at)`,
  `CREATE INDEX IF NOT EXISTS balance_adjustment_requests_user_idx
     ON balance_adjustment_requests (user_id, requested_at DESC)`,

  /* One adjustment per produced ledger row, so one approval cannot move money twice. */
  `CREATE UNIQUE INDEX IF NOT EXISTS balance_adjustment_requests_executed_txn_key
     ON balance_adjustment_requests (executed_transaction_id)
     WHERE executed_transaction_id IS NOT NULL`,
];

export async function runBalanceAdjustmentMigration(): Promise<void> {
  for (const statement of BALANCE_ADJUSTMENT_DDL) {
    await db.execute(sql.raw(statement));
  }
  console.log("[Migrate] balance adjustment workflow ready");
}
