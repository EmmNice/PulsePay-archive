import { sql } from "drizzle-orm";

import { db } from "./db";

export const CARD_RECONCILIATION_DDL: readonly string[] = [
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
  `CREATE UNIQUE INDEX IF NOT EXISTS card_balance_drift_open_idx
     ON card_balance_drift (card_id) WHERE status = 'OPEN'`,
  `CREATE INDEX IF NOT EXISTS card_balance_drift_status_idx
     ON card_balance_drift (status, severity)`,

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
  `CREATE UNIQUE INDEX IF NOT EXISTS card_funding_recon_provider_txn_idx
     ON card_funding_reconciliation (provider_transaction_id)
     WHERE provider_transaction_id IS NOT NULL`,

  `ALTER TABLE card_funding_reconciliation
     ADD COLUMN IF NOT EXISTS operation_kind text NOT NULL DEFAULT 'CUSTOMER_FUNDING'`,
  `ALTER TABLE card_funding_reconciliation
     ADD COLUMN IF NOT EXISTS observation_card_transaction_id integer`,
  `ALTER TABLE card_funding_reconciliation
     ADD COLUMN IF NOT EXISTS source_card_transaction_id integer`,
  `ALTER TABLE card_funding_reconciliation
     ADD COLUMN IF NOT EXISTS requested_by varchar`,
  `ALTER TABLE card_funding_reconciliation
     ADD COLUMN IF NOT EXISTS pending_fx_spread_ngn numeric(14,2)`,
  `ALTER TABLE card_funding_reconciliation ALTER COLUMN amount_ngn DROP NOT NULL`,

  `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS balance_synced_at timestamp`,

  `UPDATE virtual_cards
     SET balance_synced_at = status_synced_at
     WHERE balance_synced_at IS NULL AND status_synced_at IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS card_ledger_reversals (
     id serial PRIMARY KEY,
     card_id text NOT NULL,
     user_id varchar NOT NULL,
     wallet_id integer,
     currency text NOT NULL,
     incident_ref text NOT NULL,
     reason text NOT NULL,
     refundable_amount numeric(14,2) NOT NULL,
     amount numeric(14,2) NOT NULL,
     from_card_ledger numeric(14,2) NOT NULL,
     from_wallet_ledger numeric(14,2) NOT NULL,
     routes_agree boolean NOT NULL,
     derivation text NOT NULL,
     related_card_transaction_ids text,
     related_wallet_transaction_ids text,
     status text NOT NULL DEFAULT 'PROPOSED',
     blocked_reason text,
     proposed_by varchar,
     proposed_at timestamp NOT NULL DEFAULT now(),
     approved_by varchar,
     approved_at timestamp,
     rejected_by varchar,
     rejected_at timestamp,
     executed_by varchar,
     executed_at timestamp,
     wallet_transaction_id integer,
     updated_at timestamp NOT NULL DEFAULT now(),
     CONSTRAINT card_ledger_reversals_amount_within_refundable
       CHECK (amount <= refundable_amount AND amount >= 0)
   )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS card_ledger_reversals_incident_ref_key
     ON card_ledger_reversals (incident_ref)`,
  `CREATE INDEX IF NOT EXISTS card_ledger_reversals_status_idx ON card_ledger_reversals (status)`,
  `CREATE INDEX IF NOT EXISTS card_ledger_reversals_card_idx ON card_ledger_reversals (card_id)`,

  `ALTER TABLE card_webhook_events ADD COLUMN IF NOT EXISTS deferred_attempts integer NOT NULL DEFAULT 0`,
  `ALTER TABLE card_webhook_events ADD COLUMN IF NOT EXISTS next_attempt_at timestamp`,
  `CREATE INDEX IF NOT EXISTS card_webhook_events_deferred_idx
     ON card_webhook_events (process_status, next_attempt_at)
     WHERE process_status = 'deferred'`,
];

export async function runCardReconciliationMigrations(): Promise<void> {
  for (const statement of CARD_RECONCILIATION_DDL) {
    await db.execute(sql.raw(statement));
  }
  console.log("[Migrate] card reconciliation tables ready");
}
