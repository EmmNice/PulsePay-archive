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
   * ── The queue learns to hold TWO kinds of unresolved issuer credit ──────────
   *
   * A customer funding and an administrator's refund of a card charge both end in the same
   * place: the issuer said it settled, and there is no transaction id to prove which movement
   * that was. The evidence is worth keeping for both. The VERDICTS are not interchangeable —
   * the sweep's customer-funding outcomes notify a customer and can raise a naira refund
   * decision, neither of which is true of a refund nobody paid naira for. `operation_kind`
   * defaults to CUSTOMER_FUNDING so every row that already exists keeps its current meaning,
   * and the sweep filters on it (see cards/fundingReconciler.ts).
   *
   * No DDL is needed for the second guard, and it is worth saying so here rather than leaving its
   * absence to be read as an omission: a CARD_REFUND row is also WRITTEN in status MANUAL_REVIEW,
   * which no sweep's `status IN ('PENDING','NEEDS_REVIEW')` list selects — including the previous
   * release's, which is still serving during a rolling deploy and has no operation_kind filter.
   * `status` is free text with a default, so the new value needs no migration; the due index stays
   * partial on the sweepable statuses, which correctly leaves these rows out of it.
   */
  `ALTER TABLE card_funding_reconciliation
     ADD COLUMN IF NOT EXISTS operation_kind text NOT NULL DEFAULT 'CUSTOMER_FUNDING'`,
  /*
   * The ledger observation and, for a refund, the original charge being held. Recorded so a
   * human closing the row reads the links rather than re-matching by amount and time — the
   * matching this codebase refuses to do anywhere money is decided.
   */
  `ALTER TABLE card_funding_reconciliation
     ADD COLUMN IF NOT EXISTS observation_card_transaction_id integer`,
  `ALTER TABLE card_funding_reconciliation
     ADD COLUMN IF NOT EXISTS source_card_transaction_id integer`,
  /* Who asked for it, so an operator-initiated row is never read as a customer's own funding. */
  `ALTER TABLE card_funding_reconciliation
     ADD COLUMN IF NOT EXISTS requested_by varchar`,
  /*
   * FX spread earned on a funding whose identity is unproven, and therefore deliberately not yet
   * booked to platform_revenue. Parked here so resolution can book it instead of losing it.
   */
  `ALTER TABLE card_funding_reconciliation
     ADD COLUMN IF NOT EXISTS pending_fx_spread_ngn numeric(14,2)`,
  /*
   * A card refund crosses no currency, so it has no naira leg. NOT NULL here would force a naira
   * figure to be invented for those rows, and an invented amount on a reconciliation queue is the
   * number somebody would later refund.
   */
  `ALTER TABLE card_funding_reconciliation ALTER COLUMN amount_ngn DROP NOT NULL`,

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

  /*
   * ── ARM THE GUARD ON CARDS THAT ALREADY EXIST ───────────────────────────────
   *
   * Adding the column is not enough. The guard reads
   *
   *     WHERE balance_synced_at IS NULL OR balance_synced_at <= <event time>
   *
   * and NULL means "anything is newer" — deliberately, because a card whose balance has never
   * been synced has no moment to compare against. But every card that existed before this
   * migration has a synced balance and a NULL here, so until its next `card.updated` arrives the
   * guard is OFF and any stale delivery wins.
   *
   * That is not theoretical. Replaying the USD card's dropped creation event (inbox row 18,
   * `card_balance: 1`, event time 2026-09-07T17:19:35Z) against `balance_synced_at IS NULL`
   * would have written $1.00 over a real balance of $2.34 — turning a $1.00 bookkeeping gap
   * into $1.34 of destroyed customer balance. Caught before running it, on 2026-09-10.
   *
   * `status_synced_at` is the honest floor to seed from. It is a RECEIPT clock — both webhook
   * handlers set it to `new Date()` — so it is not the event's own time and is generally a little
   * later. That inaccuracy is in the safe direction: seeding slightly late can only cause the
   * guard to REJECT an event, never to accept a stale one. A wrongly rejected delivery leaves a
   * stale balance that the drift detector reports; a wrongly accepted one silently destroys a
   * balance. Given one had to be chosen, this is the one to choose.
   *
   * Guarded on IS NULL, so it seeds once and never overwrites a real event time afterwards.
   */
  `UPDATE virtual_cards
     SET balance_synced_at = status_synced_at
     WHERE balance_synced_at IS NULL AND status_synced_at IS NOT NULL`,

  /*
   * ── Approved reversals of card movement the issuer never took part in ───────
   *
   * The ₦2,998 correction and anything like it. Every safety property of a reversal is a
   * property of a persisted row: the amount is derived and frozen before a human sees it, the
   * approval is recorded separately from the execution, and the whole thing must be impossible
   * to run twice.
   *
   * `amount <= refundable_amount` is a database CHECK rather than a code guard, because code
   * guards are bypassable by the next caller and this one decides how much customer money
   * moves. `refundable_amount` is itself derived from the ledger — see cards/ledgerReversal.ts.
   */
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

  /*
   * ONE proposal per incident, enforced by the database.
   *
   * This is the outer of the two guards against paying twice; the inner one is the conditional
   * status claim in `executeApprovedReversal`. A unique index alone would not stop a second
   * execution of the SAME row, and the claim alone would not stop two rows being proposed for
   * one incident. Both are needed.
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS card_ledger_reversals_incident_ref_key
     ON card_ledger_reversals (incident_ref)`,
  `CREATE INDEX IF NOT EXISTS card_ledger_reversals_status_idx ON card_ledger_reversals (status)`,
  `CREATE INDEX IF NOT EXISTS card_ledger_reversals_card_idx ON card_ledger_reversals (card_id)`,

  /*
   * ── The webhook inbox learns to WAIT ───────────────────────────────────────
   *
   * `process_status = 'deferred'` plus a retry counter. A `card.transaction` naming a card that
   * is not in `virtual_cards` yet is not a foreign card — it is usually PulsePay's own card,
   * mid-creation. USD card `card_19LrkAY4mmCYwPAJ6qzz` lost that race by 86 ms and its $1.00
   * creation credit was dropped as terminal; the NGN card won the same race by 214 ms and was
   * recorded. Same code, opposite outcome, decided by network timing.
   */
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
