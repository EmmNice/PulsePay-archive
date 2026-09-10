/**
 * The table for wallet balance drift detection.
 * ─────────────────────────────────────────────────────────────────────────────
 * Idempotent (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`) and registered
 * NON-FATALLY in app.ts, following `runCardReconciliationMigrations`.
 *
 * Non-fatal for the same reason the card drift table is: this holds findings ABOUT money, not
 * money. If the DDL fails, the sweep degrades to logging and the system behaves as it did
 * before the detector existed — a loss of visibility, not of function. Failing the boot over
 * it would turn a diagnostics gap into an outage.
 *
 * The SQL below must mirror `walletBalanceDrift` in `lib/db/src/schema/schema.ts`. That
 * duplication is the repository convention: a divergence between model and migration fails a
 * test rather than production. See `__tests__/walletDriftDdlMirrorsModel.test.ts`.
 */
import { sql } from "drizzle-orm";

import { db } from "./db";

export const WALLET_DRIFT_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS wallet_balance_drift (
     id serial PRIMARY KEY,
     wallet_id integer NOT NULL,
     user_id varchar NOT NULL,
     currency text NOT NULL,
     kinds text NOT NULL,
     severity text NOT NULL,
     stored_balance numeric(14,2) NOT NULL,
     ledger_head numeric(14,2),
     stored_minus_ledger_head numeric(14,2),
     net_unexplained numeric(14,2),
     break_count integer NOT NULL DEFAULT 0,
     arithmetic_fault_count integer NOT NULL DEFAULT 0,
     detail text,
     related_transaction_ids text,
     status text NOT NULL DEFAULT 'OPEN',
     check_count integer NOT NULL DEFAULT 1,
     first_detected_at timestamp NOT NULL DEFAULT now(),
     last_checked_at timestamp NOT NULL DEFAULT now(),
     resolved_at timestamp,
     resolved_by varchar,
     resolution_note text
   )`,
  /*
   * One OPEN incident per wallet, enforced by the database. The sweep runs on a timer and can
   * overlap itself, so "check then insert" would duplicate a finding.
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS wallet_balance_drift_open_idx
     ON wallet_balance_drift (wallet_id) WHERE status = 'OPEN'`,
  `CREATE INDEX IF NOT EXISTS wallet_balance_drift_status_idx
     ON wallet_balance_drift (status, severity)`,
];

export async function runWalletDriftMigrations(): Promise<void> {
  for (const statement of WALLET_DRIFT_DDL) {
    await db.execute(sql.raw(statement));
  }
  console.log("[Migrate] wallet balance drift table ready");
}
