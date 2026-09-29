import { sql } from "drizzle-orm";

import { db } from "./db";

/**
 * The manual balance adjustment workflow, and the test-actor marker it depends on.
 *
 * Creating money by hand was a single PATCH that moved the money in the same breath as asking for it.
 * This installs the record of a reviewed decision instead: who asked, why, on what evidence, who
 * decided, whether a rule was overridden, and which ledger entry resulted.
 *
 * `users.is_test_actor` is here rather than in its own migration because the workflow is the only thing
 * that reads it, and installing the table without it would leave the test-actor guard silently
 * inoperative — a guard that cannot see its own input is worse than an absent one.
 */
export const BALANCE_ADJUSTMENT_DDL: readonly string[] = [
  /*
   * Two markers, because there are two identities. `staff_accounts` is the administrator taking the
   * action; `users` is the customer whose balance would move. The workflow needs both — a test actor
   * may only adjust a test customer — and conflating them would let a real admin be mistaken for a
   * test one, or worse, the reverse.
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
   * The amount is a magnitude and the direction carries the sign. A negative amount with a DEBIT
   * direction would be a credit wearing a debit's name, and every report reading this table would
   * disagree with the ledger.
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
   * An executed row has to say what it produced and when. Enforced in the database because the whole
   * value of this table is answering "show me the ledger entry this approval caused" — and a row that
   * claims EXECUTED with nothing to point at cannot answer it.
   *
   * A simulated run is exempt: it reached a terminal state precisely by moving no money.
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

  /* A rejection without a decider is unattributable, which defeats the point of recording it. */
  `ALTER TABLE balance_adjustment_requests
     DROP CONSTRAINT IF EXISTS balance_adjustment_requests_rejected_is_attributed`,
  `ALTER TABLE balance_adjustment_requests
     ADD CONSTRAINT balance_adjustment_requests_rejected_is_attributed
     CHECK (state <> 'REJECTED' OR decided_by IS NOT NULL)`,

  `CREATE INDEX IF NOT EXISTS balance_adjustment_requests_state_idx
     ON balance_adjustment_requests (state, requested_at)`,
  `CREATE INDEX IF NOT EXISTS balance_adjustment_requests_user_idx
     ON balance_adjustment_requests (user_id, requested_at DESC)`,

  /* One adjustment per produced ledger row: "the money moved twice for one approval" is unrepresentable. */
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
