/**
 * The gift-card voucher table.
 *
 * ## WHY THIS IS A MIGRATION
 * ─────────────────────────────────────────────────────────────────────────────
 * Deploys do not run `drizzle-kit push`, so a table that exists only in the Drizzle schema does not
 * exist in production. Without this, the first voucher purchase would debit a customer's wallet, call
 * the provider, receive a real voucher code, and then fail to store it with "relation
 * voucher_orders does not exist" — money gone, gift card bought, code lost. That is the worst
 * possible shape for a missing table, which is why the column comments below say so in the database
 * itself rather than only here.
 *
 * ## WHY IT IS NOT FAIL-CLOSED AT BOOT
 * ─────────────────────────────────────────────────────────────────────────────
 * `runIdempotencyMigration` rethrows and refuses to serve, because no money route can be protected
 * without it. This one does not, and the difference is worth stating:
 *
 *   · vouchers are a single product surface behind `vouchers_enabled`, which ships FALSE. A
 *     deployment whose voucher table is missing simply cannot sell vouchers.
 *   · refusing to boot would take transfers, cards and bill payments down with it — trading a whole
 *     bank's availability for one disabled product is the wrong way round.
 *
 * The safety that fail-closed would have bought is bought instead at the point of use: the purchase
 * path must verify the table before it debits anybody. A boot that logs this error and carries on is
 * only acceptable because that check exists — if the purchase path is ever written to trust the
 * table's presence, this decision has to be revisited.
 *
 * ## WHY THE CHECK CONSTRAINTS ARE ADDED SEPARATELY
 * ─────────────────────────────────────────────────────────────────────────────
 * Postgres has no `ALTER TABLE … ADD CONSTRAINT IF NOT EXISTS`. Each is wrapped in a
 * `DO $$ … IF NOT EXISTS (SELECT 1 FROM pg_constraint …)` block rather than executed and having its
 * duplicate-object error swallowed, because swallowing that error would also swallow the case where
 * the constraint failed because existing data violates it — the one case somebody must hear about.
 *
 * Idempotent throughout: safe on a fresh database and on one already migrated.
 */
import { pool } from "./db.js";

const VOUCHER_ORDERS_SQL = [
  `
  CREATE TABLE IF NOT EXISTS voucher_orders (
    id serial PRIMARY KEY,
    user_id varchar NOT NULL,
    transaction_id integer NOT NULL,
    provider varchar(40) NOT NULL DEFAULT 'suregifts',
    provider_reference text NOT NULL,
    provider_order_number text,
    product_code varchar(60) NOT NULL,
    product_name text,
    face_value numeric(12,2) NOT NULL,
    amount_paid numeric(12,2) NOT NULL,
    provider_amount_due numeric(12,2),
    currency varchar(3) NOT NULL DEFAULT 'NGN',
    status varchar(20) NOT NULL DEFAULT 'pending',
    provider_status text,
    voucher_code_encrypted text,
    voucher_pin_encrypted text,
    voucher_serial text,
    balance numeric(12,2),
    balance_updated_at timestamp,
    expires_at timestamp,
    revealed_at timestamp,
    reveal_count integer NOT NULL DEFAULT 0,
    last_requery_at timestamp,
    requery_count integer NOT NULL DEFAULT 0,
    failure_reason text,
    created_at timestamp NOT NULL DEFAULT now(),
    updated_at timestamp NOT NULL DEFAULT now()
  )
  `,
  `COMMENT ON TABLE voucher_orders IS 'One gift-card voucher bought on a customer''s behalf. Separate from transactions because the debit is final while the voucher behind it can still be pending, arrive late, or be refunded.'`,

  /*
   * The comments below are written for whoever opens this table during an incident with no access to
   * the source. The two that matter most are the encrypted pair: a reader who does not know these are
   * bearer instruments is a reader who might select them into a support export.
   */
  `COMMENT ON COLUMN voucher_orders.transaction_id IS 'The ledger row that paid for this voucher. UNIQUE: one debit must never yield two vouchers.'`,
  `COMMENT ON COLUMN voucher_orders.provider_reference IS 'OUR reference, minted once before the order call and never recomputed. UNIQUE. This is what the provider is requeried by.'`,
  `COMMENT ON COLUMN voucher_orders.provider_order_number IS 'The provider''s own order id. Operational only — never shown to a customer (white label).'`,
  `COMMENT ON COLUMN voucher_orders.voucher_code_encrypted IS 'BEARER SECRET, AES-256-GCM via encryptPii. Half of a spendable instrument. Never select this into a list query, a log, an export or an email.'`,
  `COMMENT ON COLUMN voucher_orders.voucher_pin_encrypted IS 'BEARER SECRET, AES-256-GCM via encryptPii. The other half. Same rules.'`,
  `COMMENT ON COLUMN voucher_orders.voucher_serial IS 'Plaintext on purpose: identifies a voucher for support without being able to spend it, like a card''s last four.'`,
  `COMMENT ON COLUMN voucher_orders.face_value IS 'What the voucher is worth.'`,
  `COMMENT ON COLUMN voucher_orders.amount_paid IS 'What the customer was debited. Differs from face_value under a discount, fee or promotional price.'`,

  /*
   * ── COLUMNS ADDED AFTER THE TABLE SHIPPED ─────────────────────────────────
   *
   * `CREATE TABLE IF NOT EXISTS` above is a no-op against the already-deployed table, so new columns
   * have to be added explicitly or they would exist only on databases created after this change —
   * the schema would then differ between production and every fresh environment, and the difference
   * would first show up as an insert failing in production only.
   *
   * `ADD COLUMN IF NOT EXISTS` is safe to re-run, and all three are nullable with no default, so
   * this does not rewrite the table or take a long lock.
   */
  `ALTER TABLE voucher_orders ADD COLUMN IF NOT EXISTS provider_amount_due numeric(12,2)`,
  `ALTER TABLE voucher_orders ADD COLUMN IF NOT EXISTS balance numeric(12,2)`,
  `ALTER TABLE voucher_orders ADD COLUMN IF NOT EXISTS balance_updated_at timestamp`,

  `COMMENT ON COLUMN voucher_orders.provider_amount_due IS 'What the PROVIDER charged US (their amountDue, after discounts and fees). Distinct from amount_paid, which is what the customer paid us. Both are needed to know the margin.'`,
  `COMMENT ON COLUMN voucher_orders.balance IS 'What is LEFT on the voucher. A provider-owned snapshot from the VOUCHER_UPDATED webhook or a status read — NEVER decremented locally, because redemption happens at a merchant till we do not see.'`,
  `COMMENT ON COLUMN voucher_orders.balance_updated_at IS 'When balance was last refreshed, so the UI can show staleness instead of implying the figure is live.'`,

  /*
   * ── THE WEBHOOK LEDGER ────────────────────────────────────────────────────
   *
   * Every inbound provider notification, stored before it is acted on.
   *
   * Two jobs in one table. The UNIQUE index on `idempotency_key` is the deduplication: the provider
   * retries up to five times and counts a timeout as a failure, so the same event WILL arrive twice,
   * including after we processed it successfully but answered too slowly. Making the insert the claim
   * means the database decides who processes it — an in-process cache would let two workers both win.
   *
   * The rest is the audit trail. `payload` is REDACTED before it is written: a voucher code in a
   * webhook log is the same leak as a voucher code in an application log, and this table is exactly
   * the sort of thing that gets exported wholesale during an investigation.
   */
  `
  CREATE TABLE IF NOT EXISTS voucher_webhook_events (
    id serial PRIMARY KEY,
    idempotency_key text NOT NULL,
    event_type text NOT NULL,
    provider_reference text,
    provider_order_number text,
    order_status text,
    voucher_order_id integer,
    payload jsonb,
    outcome text,
    received_at timestamp NOT NULL DEFAULT now(),
    processed_at timestamp
  )
  `,
  `COMMENT ON TABLE voucher_webhook_events IS 'Every inbound gift-card webhook. The unique idempotency_key is what makes a redelivery a no-op; payload is redacted and never contains a voucher code or PIN.'`,
  `COMMENT ON COLUMN voucher_webhook_events.idempotency_key IS 'Derived from the event contents (their documented recipe). UNIQUE — the insert IS the claim, so exactly one worker processes a redelivered event.'`,
  `COMMENT ON COLUMN voucher_webhook_events.payload IS 'REDACTED provider payload for forensics. Never contains code or pin — see redactOrder in suregifts.ts.'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS voucher_webhook_events_key_idx ON voucher_webhook_events (idempotency_key)`,
  `CREATE INDEX IF NOT EXISTS voucher_webhook_events_reference_idx ON voucher_webhook_events (provider_reference)`,
  `COMMENT ON COLUMN voucher_orders.status IS 'PulsePay lifecycle: pending | issued | failed | refunded. NOT the provider''s vocabulary — see provider_status.'`,
  `COMMENT ON COLUMN voucher_orders.provider_status IS 'The provider''s last raw status string, kept for forensics. PARTIALLY_COMPLETED has no equivalent in status and must not be stored there.'`,

  /* The double-charge guards. Both are the last line behind the idempotency middleware. */
  `CREATE UNIQUE INDEX IF NOT EXISTS voucher_orders_provider_reference_idx ON voucher_orders (provider_reference)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS voucher_orders_transaction_idx ON voucher_orders (transaction_id)`,
  /* The customer's own list, newest first. */
  `CREATE INDEX IF NOT EXISTS voucher_orders_user_idx ON voucher_orders (user_id, created_at DESC)`,
  /*
   * The reconciler's sweep: unresolved rows, least-recently-requeried first. `NULLS FIRST` so a row
   * that has never been requeried is picked up before one that has — otherwise a backlog would
   * starve exactly the newest pending orders, which are the ones a customer is waiting on.
   */
  `CREATE INDEX IF NOT EXISTS voucher_orders_sweep_idx ON voucher_orders (status, last_requery_at NULLS FIRST)`,
] as const;

const VOUCHER_ORDERS_CONSTRAINTS_SQL = [
  /*
   * Status is constrained rather than left to the application. The reconciler, the purchase path and
   * any future admin tool all write this column, and a typo'd status is a row no sweep will ever pick
   * up again — a pending voucher that silently stops being reconciled.
   */
  `
  DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'voucher_orders_status_chk') THEN
      ALTER TABLE voucher_orders
        ADD CONSTRAINT voucher_orders_status_chk
        CHECK (status IN ('pending', 'issued', 'failed', 'refunded'));
    END IF;
  END $$;
  `,
  /*
   * Money must be positive. `storage.debitWallet` already refuses non-finite and non-positive
   * amounts, so this cannot be reached through the purchase path — it is here for the paths that do
   * not exist yet. A zero-value voucher row would be a gift card worth nothing that a customer paid
   * for, and it is cheaper to make that unrepresentable than to remember to check it.
   */
  `
  DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'voucher_orders_amounts_chk') THEN
      ALTER TABLE voucher_orders
        ADD CONSTRAINT voucher_orders_amounts_chk
        CHECK (face_value > 0 AND amount_paid > 0);
    END IF;
  END $$;
  `,
  /*
   * A voucher that is `issued` must actually carry a code.
   *
   * This is the constraint that makes the classifier's caution enforceable at rest: `COMPLETED with
   * no voucher code` is treated as INDETERMINATE in `suregifts.ts`, and this makes it impossible to
   * persist that contradiction even if some later code path decides to trust the status word. A
   * customer whose voucher reads "issued" with nothing in it has been charged for an empty box.
   */
  `
  DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'voucher_orders_issued_has_code_chk') THEN
      ALTER TABLE voucher_orders
        ADD CONSTRAINT voucher_orders_issued_has_code_chk
        CHECK (status <> 'issued' OR voucher_code_encrypted IS NOT NULL);
    END IF;
  END $$;
  `,
  /*
   * The later money columns, which have different rules from `face_value` and `amount_paid`.
   *
   * `balance` may be ZERO — that is a fully-redeemed voucher, the normal end of a gift card's life —
   * but it may never be negative, which would mean more was spent than the card ever held. It is
   * excluded from `voucher_orders_amounts_chk` for exactly that reason rather than folded in.
   *
   * `provider_amount_due` must be positive when present: a zero cost to us would mean the provider
   * gave us a voucher for free, which is a reconciliation bug wearing a plausible number.
   */
  `
  DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'voucher_orders_balance_chk') THEN
      ALTER TABLE voucher_orders
        ADD CONSTRAINT voucher_orders_balance_chk
        CHECK (
          (balance IS NULL OR balance >= 0)
          AND (provider_amount_due IS NULL OR provider_amount_due > 0)
        );
    END IF;
  END $$;
  `,
] as const;

/**
 * Every statement, in order, as text.
 *
 * Exported separately from the runner so the test suite can assert over the DDL without opening a
 * socket — the same split `migrate_bill_catalogue.ts` makes, and for the same reason: the property
 * worth testing is not "Postgres accepts this" but "this says what the Drizzle model says, and it is
 * safe to run on every boot against a database where it has already run".
 */
export function voucherCommands(): readonly string[] {
  return [...VOUCHER_ORDERS_SQL, ...VOUCHER_ORDERS_CONSTRAINTS_SQL];
}

export async function runVoucherMigration(): Promise<void> {
  for (const statement of voucherCommands()) {
    await pool.query(statement);
  }
}
