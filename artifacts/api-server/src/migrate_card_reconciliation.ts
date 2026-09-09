/**
 * Tables for card balance drift detection and card funding reconciliation.
 * ─────────────────────────────────────────────────────────────────────────────
 * Idempotent throughout — `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS` — and
 * registered NON-FATALLY in app.ts, following `runSwervMigrations`.
 *
 * Non-fatal is the right call here and the reasoning is worth stating, because it is the
 * opposite of the reasoning for a money table. Neither of these tables holds money or gates a
 * payment: they hold findings ABOUT money. If the DDL fails, both sweeps degrade to logging
 * and the system behaves as it did before they existed — a loss of visibility. Refusing to
 * boot over it would turn a diagnostics gap into a total outage, which is a strictly worse
 * trade for the same fault.
 *
 * The literal SQL below must mirror `cardBalanceDrift` and `cardFundingReconciliation` in
 * `lib/db/src/schema/schema.ts`. That duplication is deliberate and is the convention in this
 * repository: a divergence between the model and the migration then fails in a test rather
 * than in production.
 */
import { sql } from "drizzle-orm";

import { db } from "./db";

export const CARD_RECONCILIATION_DDL: readonly string[] = [
  /*
   * Drift incidents. Every numeric is nullable except the two figures that are always
   * knowable from our own database — a provider balance is null when the issuer could not be
   * read, and that is a meaningful value rather than a zero.
   */
  `CREATE TABLE IF NOT EXISTS card_balance_drift (
     id serial PRIMARY KEY,
     card_id text NOT NULL,
     user_id varchar NOT NULL,
     provider text,
     currency text NOT NULL,
     kinds text NOT NULL,
     severity text NOT NULL,
     provider_balance numeric(14,4),
     stored_balance numeric(14,4) NOT NULL,
     ledger_balance numeric(14,4) NOT NULL,
     pending_amount numeric(14,4),
     fee_total numeric(14,4),
     stored_minus_provider numeric(14,4),
     stored_minus_ledger numeric(14,4),
     detail text,
     last_provider_sync_at timestamp,
     related_card_transaction_ids text,
     status text NOT NULL DEFAULT 'OPEN',
     check_count integer NOT NULL DEFAULT 1,
     first_detected_at timestamp NOT NULL DEFAULT now(),
     last_checked_at timestamp NOT NULL DEFAULT now(),
     resolved_at timestamp,
     resolved_by varchar,
     resolution_note text
   )`,
  /*
   * One OPEN incident per card, enforced by the database. The sweep runs on an interval and
   * can overlap itself when a provider is slow, so "check then insert" would produce
   * duplicates for the same finding.
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS card_balance_drift_open_idx
     ON card_balance_drift (card_id) WHERE status = 'OPEN'`,
  `CREATE INDEX IF NOT EXISTS card_balance_drift_status_idx
     ON card_balance_drift (status, severity)`,

  /*
   * The funding reconciliation queue.
   */
  `CREATE TABLE IF NOT EXISTS card_funding_reconciliation (
     id serial PRIMARY KEY,
     card_id text NOT NULL,
     user_id varchar NOT NULL,
     provider text,
     amount numeric(14,4) NOT NULL,
     currency text NOT NULL,
     amount_ngn numeric(14,2) NOT NULL,
     wallet_transaction_id integer,
     provider_transaction_id text,
     provider_reference text,
     provider_status_at_call text,
     reason_at_call text,
     status text NOT NULL DEFAULT 'PENDING',
     provider_verdict text,
     verdict_reason text,
     attempts integer NOT NULL DEFAULT 0,
     next_attempt_at timestamp NOT NULL DEFAULT now(),
     last_checked_at timestamp,
     last_error text,
     sla_breached_at timestamp,
     security_event_id integer,
     created_at timestamp NOT NULL DEFAULT now(),
     updated_at timestamp NOT NULL DEFAULT now(),
     resolved_at timestamp,
     resolved_by varchar,
     resolution_note text
   )`,
  `CREATE INDEX IF NOT EXISTS card_funding_recon_due_idx
     ON card_funding_reconciliation (next_attempt_at)
     WHERE status IN ('PENDING', 'NEEDS_REVIEW')`,
  `CREATE INDEX IF NOT EXISTS card_funding_recon_card_idx
     ON card_funding_reconciliation (card_id, status)`,
  /*
   * One row per issuer transaction id. A retried request that reuses the identifier must not
   * create a second claim on the same money. Partial, because the identifier is absent
   * whenever the issuer did not send one — and several such rows are legitimate.
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS card_funding_recon_provider_txn_idx
     ON card_funding_reconciliation (provider_transaction_id)
     WHERE provider_transaction_id IS NOT NULL`,

  /*
   * The EVENT time of the balance we last stored — not the time we received it.
   *
   * `status_synced_at` cannot do this job: both webhook handlers set it to `new Date()`, so it
   * records when a delivery arrived rather than what moment the balance describes. Comparing a
   * provider event's own `updated_at` against a receipt clock is meaningless, and out-of-order
   * deliveries are ordinary — Swerv fire `card.updated` and `card.transaction` for one movement
   * within milliseconds and there is no ordering guarantee between them.
   *
   * With this column the balance write is guarded: a delivery describing an OLDER moment than
   * the balance already stored is recorded and ignored rather than rolling the figure backwards.
   */
  `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS balance_synced_at timestamp`,
];

export async function runCardReconciliationMigrations(): Promise<void> {
  for (const statement of CARD_RECONCILIATION_DDL) {
    await db.execute(sql.raw(statement));
  }
  console.log("[Migrate] card reconciliation tables ready");
}
