import { pool } from "./db.js";
import { FAILURE_SETTING_SEEDS } from "./cards/failurePolicy.js";
import {
  CARD_PRICING_SETTING_SEEDS,
  DEFAULT_CARD_ISSUANCE_FEE_NGN,
  DEFAULT_CARD_MAINTENANCE_FEE_USD,
  ISSUANCE_FEE_NGN_SUPERSEDED_VALUES,
  MAINTENANCE_FEE_SUPERSEDED_VALUES,
} from "./cards/fees.js";

export const WEBHOOK_EVENT_COLUMNS: Array<{ name: string; type: string; comment: string }> = [
  {
    name: "provider",
    type: "text",
    comment: "Issuer that sent this event, e.g. swerv. Null on rows predating multi-issuer support.",
  },
  {
    name: "raw_payload",
    type: "jsonb",
    comment:
      "The delivered event body, for audit and reconciliation. Confidential fields (e.g. contactless activation_code) are redacted before storage.",
  },
  {
    name: "signature_verified",
    type: "boolean",
    comment: "Whether the delivery passed shared-secret or HMAC verification. Unverified events are rejected, never processed.",
  },
  {
    name: "process_status",
    type: "text",
    comment: "received | processed | ignored | failed — the outcome of handling this event.",
  },
  { name: "process_error", type: "text", comment: "Failure reason when process_status = failed." },
  { name: "processed_at", type: "timestamp", comment: "When handling finished." },
];

export function addWebhookColumnSql(col: { name: string; type: string }): string {
  return `ALTER TABLE card_webhook_events ADD COLUMN IF NOT EXISTS ${col.name} ${col.type}`;
}

export function commentWebhookColumnSql(col: { name: string; comment: string }): string {
  return `COMMENT ON COLUMN card_webhook_events.${col.name} IS '${col.comment.replace(/'/g, "''")}'`;
}

export async function runSwervMigrations(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS provider_customers (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      provider text NOT NULL,
      provider_customer_id text NOT NULL,
      status text,
      tier text,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    )
  `);
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS provider_customers_user_provider_idx
       ON provider_customers (user_id, provider)`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS provider_customers_provider_customer_idx
       ON provider_customers (provider, provider_customer_id)`,
  );

  const { rows: cardsTable } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'virtual_cards'`,
  );
  if (cardsTable.length > 0) {
    await pool.query(`ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS provider text`);
    await pool.query(
      `COMMENT ON COLUMN virtual_cards.provider IS ` +
        `'Issuer holding this card: swerv | psb. Set at issuance and never changed — ` +
        `a routing change must not retarget existing cards. Null means legacy or fabricated; ` +
        `resolve by currency.'`,
    );

    await pool.query(
      `CREATE INDEX IF NOT EXISTS virtual_cards_provider_idx ON virtual_cards (provider)`,
    );
  } else {
    console.warn(
      "[Swerv migration] virtual_cards does not exist yet — skipping the provider column. " +
        "drizzle-kit push will create it from the schema.",
    );
  }

  const { rows: eventsTable } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'card_webhook_events'`,
  );
  if (eventsTable.length > 0) {
    for (const col of WEBHOOK_EVENT_COLUMNS) {
      await pool.query(addWebhookColumnSql(col));
    }
    for (const col of WEBHOOK_EVENT_COLUMNS) {
      try {
        await pool.query(commentWebhookColumnSql(col));
      } catch (err) {
        console.warn(
          `[Swerv migration] could not comment card_webhook_events.${col.name}: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    await pool.query(
      `CREATE INDEX IF NOT EXISTS card_webhook_events_provider_idx
         ON card_webhook_events (provider, received_at DESC)`,
    );
  } else {
    console.warn(
      "[Swerv migration] card_webhook_events does not exist yet — skipping audit columns. " +
        "migrate_security.ts creates it.",
    );
  }

  for (const col of [
    { name: "synced_kyc_tier", type: "integer", comment: "Highest PulsePay KYC tier successfully synchronised to this provider." },
    { name: "card_eligible", type: "boolean", comment: "Whether the provider considers this customer ready for card issuance. Derived from their reported status, never assumed from a successful submission." },
    { name: "last_synced_at", type: "timestamp", comment: "When the provider last reported something about this customer." },
  ]) {
    await pool.query(
      `ALTER TABLE provider_customers ADD COLUMN IF NOT EXISTS ${col.name} ${col.type}`,
    );
    try {
      await pool.query(
        `COMMENT ON COLUMN provider_customers.${col.name} IS '${col.comment.replace(/'/g, "''")}'`,
      );
    } catch (err) {
      console.warn(
        `[Swerv migration] could not comment provider_customers.${col.name}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS card_kyc_sync (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      provider text NOT NULL,
      tier integer NOT NULL,
      status text NOT NULL DEFAULT 'pending',
      attempts integer NOT NULL DEFAULT 0,
      next_attempt_at timestamp NOT NULL DEFAULT now(),
      last_error text,
      operation text,
      synced_at timestamp,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    )
  `);
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS card_kyc_sync_user_provider_tier_idx
       ON card_kyc_sync (user_id, provider, tier)`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS card_kyc_sync_due_idx
       ON card_kyc_sync (status, next_attempt_at)`,
  );
  try {
    await pool.query(
      `COMMENT ON TABLE card_kyc_sync IS ` +
        `'Outbox for synchronising APPROVED PulsePay KYC tiers to a card provider. ` +
        `Stores no KYC data — the payload is rebuilt from the authoritative users columns ` +
        `at send time so this table can never become a second copy of a BVN.'`,
    );
  } catch {
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS card_failures (
      id serial PRIMARY KEY,
      card_id text NOT NULL,
      user_id varchar NOT NULL,
      provider text NOT NULL,
      provider_event_key text NOT NULL,
      provider_reference text,
      provider_reason text,
      category text NOT NULL,
      billability text NOT NULL,
      counts_towards_protection boolean NOT NULL DEFAULT false,
      amount numeric(14,4),
      currency text,
      merchant_name text,
      provider_charge_amount numeric(14,4),
      customer_fee_usd numeric(10,2),
      fee_transaction_id integer,
      outstanding_fee_ngn numeric(14,2),
      recovered_at timestamp,
      created_at timestamp NOT NULL DEFAULT now()
    )
  `);
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS card_failures_provider_event_idx
       ON card_failures (provider, provider_event_key)`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS card_failures_card_created_idx
       ON card_failures (card_id, created_at DESC)`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS card_failures_outstanding_idx
       ON card_failures (user_id, recovered_at)`,
  );
  await pool.query(
    `ALTER TABLE card_failures ADD COLUMN IF NOT EXISTS provider_reference text`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS card_failures_provider_reference_idx
       ON card_failures (provider, provider_reference)`,
  );

  await pool.query(
    `ALTER TABLE virtual_cards
       ADD COLUMN IF NOT EXISTS consecutive_declines integer NOT NULL DEFAULT 0`,
  );
  await pool.query(
    `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS decline_review_required_at timestamp`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS virtual_cards_decline_review_idx
       ON virtual_cards (decline_review_required_at)
       WHERE decline_review_required_at IS NOT NULL`,
  );

  const { rows: settingsTable } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'card_settings'`,
  );
  if (settingsTable.length > 0) {
    for (const s of [...FAILURE_SETTING_SEEDS, ...CARD_PRICING_SETTING_SEEDS]) {
      await pool.query(
        `INSERT INTO card_settings (key, value, description)
         VALUES ($1, $2, $3)
         ON CONFLICT (key) DO NOTHING`,
        [s.key, s.value, s.description],
      );
    }

    const maintenanceMove = await pool.query(
      `UPDATE card_settings
          SET value = $1,
              updated_at = now()
        WHERE key = 'card_maintenance_fee_usd'
          AND value = ANY($2::text[])
        RETURNING value`,
      [String(DEFAULT_CARD_MAINTENANCE_FEE_USD), MAINTENANCE_FEE_SUPERSEDED_VALUES],
    );
    if (maintenanceMove.rows.length > 0) {
      console.log(
        `[Swerv migration] card maintenance fee moved to $${DEFAULT_CARD_MAINTENANCE_FEE_USD} ` +
          `(was a superseded default). Charged in naira at card_settings.fx_base_rate.`,
      );
    }

    const ngnIssuanceMove = await pool.query(
      `UPDATE card_settings
          SET value = $1,
              updated_at = now()
        WHERE key = 'card_issuance_fee_ngn'
          AND value = ANY($2::text[])
        RETURNING value`,
      [String(DEFAULT_CARD_ISSUANCE_FEE_NGN), ISSUANCE_FEE_NGN_SUPERSEDED_VALUES],
    );
    if (ngnIssuanceMove.rows.length > 0) {
      console.log(
        `[Swerv migration] NGN card issuance fee moved to ₦${DEFAULT_CARD_ISSUANCE_FEE_NGN} ` +
          `(was a superseded default, set while naira cards had no issuer).`,
      );
    }
  } else {
    console.warn(
      "[Swerv migration] card_settings does not exist — the failed-transaction fee and " +
        "protection rules will fall back to their compiled defaults and the admin panel " +
        "will show nothing to edit.",
    );
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS card_withdrawals (
      id serial PRIMARY KEY,
      card_id text NOT NULL,
      user_id varchar NOT NULL,
      provider text,
      amount numeric(14,4) NOT NULL,
      currency text NOT NULL,
      provider_settled_amount numeric(14,4),
      status text NOT NULL DEFAULT 'PENDING',
      fx_base_rate numeric(14,4),
      fx_markup_rate numeric(10,6),
      gross_ngn numeric(14,2),
      fee_ngn numeric(14,2),
      net_ngn numeric(14,2) NOT NULL,
      provider_ref text,
      card_transaction_id integer,
      wallet_transaction_id integer,
      failure_reason text,
      confirmed_at timestamp,
      failed_at timestamp,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    )
  `);
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS card_withdrawals_one_pending_per_card_idx
       ON card_withdrawals (card_id) WHERE status = 'PENDING'`,
  );
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS card_withdrawals_provider_ref_idx
       ON card_withdrawals (provider, provider_ref) WHERE provider_ref IS NOT NULL`,
  );
  await pool.query(
    `ALTER TABLE card_withdrawals
       ADD COLUMN IF NOT EXISTS provider_transaction_id text`,
  );
  await pool.query(
    `ALTER TABLE card_withdrawals
       ADD COLUMN IF NOT EXISTS provider_auth_reference text`,
  );
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS card_withdrawals_provider_txn_idx
       ON card_withdrawals (provider, provider_transaction_id)
       WHERE provider_transaction_id IS NOT NULL`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS card_withdrawals_status_created_idx
       ON card_withdrawals (status, created_at)`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS card_withdrawals_user_idx
       ON card_withdrawals (user_id, created_at DESC)`,
  );

  await pool.query(`
    CREATE TABLE IF NOT EXISTS card_obligations (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      source text NOT NULL,
      source_ref text NOT NULL,
      card_id text,
      provider text,
      provider_ref text,
      reason text NOT NULL,
      amount_usd numeric(14,4),
      amount_ngn numeric(14,2) NOT NULL,
      fx_base_rate numeric(14,4),
      recovered_ngn numeric(14,2) NOT NULL DEFAULT '0.00',
      outstanding_ngn numeric(14,2) NOT NULL,
      status text NOT NULL DEFAULT 'OUTSTANDING',
      written_off_by text,
      settled_at timestamp,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    )
  `);
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS card_obligations_source_idx
       ON card_obligations (source, source_ref)`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS card_obligations_user_status_idx
       ON card_obligations (user_id, status)`,
  );
  await pool.query(`
    CREATE TABLE IF NOT EXISTS card_obligation_recoveries (
      id serial PRIMARY KEY,
      obligation_id integer NOT NULL,
      user_id varchar NOT NULL,
      source text NOT NULL,
      amount_ngn numeric(14,2) NOT NULL,
      transaction_id integer,
      created_at timestamp NOT NULL DEFAULT now()
    )
  `);
  await pool.query(
    `ALTER TABLE card_obligation_recoveries DROP COLUMN IF EXISTS amount_usd`,
  );
  await pool.query(
    `ALTER TABLE card_obligation_recoveries DROP COLUMN IF EXISTS fx_rate`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS card_obligation_recoveries_obligation_idx
       ON card_obligation_recoveries (obligation_id)`,
  );

  console.log(
    "[Swerv migration] provider_customers (+KYC readiness), virtual_cards.provider, " +
      "card_webhook_events audit columns, card_kyc_sync, card_failures, the " +
      "failure-policy settings, card_withdrawals and card_obligations are in place.",
  );
}
