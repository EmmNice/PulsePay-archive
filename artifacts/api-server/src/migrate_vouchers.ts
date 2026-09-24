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

  `COMMENT ON COLUMN voucher_orders.transaction_id IS 'The ledger row that paid for this voucher. UNIQUE: one debit must never yield two vouchers.'`,
  `COMMENT ON COLUMN voucher_orders.provider_reference IS 'OUR reference, minted once before the order call and never recomputed. UNIQUE. This is what the provider is requeried by.'`,
  `COMMENT ON COLUMN voucher_orders.provider_order_number IS 'The provider''s own order id. Operational only — never shown to a customer (white label).'`,
  `COMMENT ON COLUMN voucher_orders.voucher_code_encrypted IS 'BEARER SECRET, AES-256-GCM via encryptPii. Half of a spendable instrument. Never select this into a list query, a log, an export or an email.'`,
  `COMMENT ON COLUMN voucher_orders.voucher_pin_encrypted IS 'BEARER SECRET, AES-256-GCM via encryptPii. The other half. Same rules.'`,
  `COMMENT ON COLUMN voucher_orders.voucher_serial IS 'Plaintext on purpose: identifies a voucher for support without being able to spend it, like a card''s last four.'`,
  `COMMENT ON COLUMN voucher_orders.face_value IS 'What the voucher is worth.'`,
  `COMMENT ON COLUMN voucher_orders.amount_paid IS 'What the customer was debited. Differs from face_value under a discount, fee or promotional price.'`,

  `ALTER TABLE voucher_orders ADD COLUMN IF NOT EXISTS provider_amount_due numeric(12,2)`,
  `ALTER TABLE voucher_orders ADD COLUMN IF NOT EXISTS balance numeric(12,2)`,
  `ALTER TABLE voucher_orders ADD COLUMN IF NOT EXISTS balance_updated_at timestamp`,

  `COMMENT ON COLUMN voucher_orders.provider_amount_due IS 'What the PROVIDER charged US (their amountDue, after discounts and fees). Distinct from amount_paid, which is what the customer paid us. Both are needed to know the margin.'`,
  `COMMENT ON COLUMN voucher_orders.balance IS 'What is LEFT on the voucher. A provider-owned snapshot from the VOUCHER_UPDATED webhook or a status read — NEVER decremented locally, because redemption happens at a merchant till we do not see.'`,
  `COMMENT ON COLUMN voucher_orders.balance_updated_at IS 'When balance was last refreshed, so the UI can show staleness instead of implying the figure is live.'`,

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

  `CREATE UNIQUE INDEX IF NOT EXISTS voucher_orders_provider_reference_idx ON voucher_orders (provider_reference)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS voucher_orders_transaction_idx ON voucher_orders (transaction_id)`,
  `CREATE INDEX IF NOT EXISTS voucher_orders_user_idx ON voucher_orders (user_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS voucher_orders_sweep_idx ON voucher_orders (status, last_requery_at NULLS FIRST)`,
] as const;

const VOUCHER_ORDERS_CONSTRAINTS_SQL = [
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

export function voucherCommands(): readonly string[] {
  return [...VOUCHER_ORDERS_SQL, ...VOUCHER_ORDERS_CONSTRAINTS_SQL];
}

export async function runVoucherMigration(): Promise<void> {
  for (const statement of voucherCommands()) {
    await pool.query(statement);
  }
}
