import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { createHmac } from "node:crypto";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.SWERV_WEBHOOK_SECRET = "whsec_test_secret";
process.env.SWERV_WEBHOOK_SIGNING_KEY = "whsign_test_key";

const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const reconcileCalls: string[] = [];
vi.mock("../../cards/lifecycle", () => ({
  async reconcileCard(cardId: string) {
    reconcileCalls.push(cardId);
    return { cardId, result: "settled", localStatus: "frozen" };
  },
}));

let getCardResult: Record<string, unknown> | null = null;
const getCardCalls: string[] = [];
vi.mock("../../card_provider_adapter", () => ({
  async getCard(cardId: string) {
    getCardCalls.push(cardId);
    return getCardResult;
  },
  CARDS_ARE_FABRICATED: false,
}));

vi.mock("../../kyc", () => ({
  encryptPii: (plain: string) => `enc:${Buffer.from(plain, "utf8").toString("base64")}`,
}));

const securityEvents: Array<{ type: string; details?: string }> = [];
vi.mock("../../securityTelemetry", () => ({
  async logSecurityEvent(type: string, meta: { details?: string }) {
    securityEvents.push({ type, details: meta?.details });
  },
  getClientIp: () => "203.0.113.9",
}));

const { handleSwervWebhook, processSwervEvent } = await import("../swervWebhook.js");

const CARD_ID = "card_123456789";
const USER_ID = "user-1";

async function resetDb() {
  await client.exec(`
    DROP TABLE IF EXISTS card_merchants;
    DROP TABLE IF EXISTS card_withdrawals;
    DROP TABLE IF EXISTS card_failures;
    DROP TABLE IF EXISTS card_settings;
    DROP TABLE IF EXISTS transactions;
    DROP TABLE IF EXISTS wallets;
    DROP TABLE IF EXISTS card_transactions;
    DROP TABLE IF EXISTS card_webhook_events;
    DROP TABLE IF EXISTS virtual_cards;
    DROP TABLE IF EXISTS users;

    CREATE TABLE users (id varchar PRIMARY KEY,
postal_code                   varchar
);

    CREATE TABLE virtual_cards (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      card_id text NOT NULL UNIQUE,
      -- The consecutive-decline streak and its review escalation. Mirrors migrate_swerv.ts;
      -- NOT NULL DEFAULT 0 so the increment cannot evaluate to NULL and stall the streak.
      consecutive_declines integer NOT NULL DEFAULT 0,
      decline_review_required_at timestamp,
      masked_number text,
      expiry_month text,
      expiry_year text,
      card_type text DEFAULT 'VISA',
      currency text DEFAULT 'USD',
      balance numeric(10,2) NOT NULL DEFAULT '0.00',
      name_on_card text,
      status text NOT NULL DEFAULT 'active',
      sync_status text NOT NULL DEFAULT 'CONFIRMED',
      sync_attempts integer NOT NULL DEFAULT 0,
      sync_last_error text,
      sync_next_retry_at timestamp,
      pending_operation text,
      freeze_reason text,
      frozen_by text,
      frozen_at timestamp,
      nsf_day integer NOT NULL DEFAULT 0,
      last_maintenance_date timestamp,
      alerts_enabled boolean NOT NULL DEFAULT true,
      full_card_number_encrypted text,
      full_card_number text,
      card_cvv text,
      card_pin_hash text,
      online_payments_enabled boolean NOT NULL DEFAULT true,
      contactless_enabled boolean NOT NULL DEFAULT true,
      spending_limit_usd numeric(10,2),
      card_pin_attempts integer NOT NULL DEFAULT 0,
      created_at timestamp DEFAULT now(),
      archived_at timestamp,
      provider_status text,
      status_synced_at timestamp,
      -- The EVENT time of the stored balance, guarding against a stale delivery rolling it
      -- backwards. Nullable, matching the model: a card whose balance has never been synced
      -- has no such moment, and the guard treats NULL as "anything is newer".
      balance_synced_at timestamp,
      provider text,
      updated_at timestamp DEFAULT now()
    );

    -- Exactly the shape migrate_security.ts creates plus the audit columns
    -- migrate_swerv.ts adds. The UNIQUE on event_key is the whole mechanism.
    CREATE TABLE card_webhook_events (
      id serial PRIMARY KEY,
      event_key text NOT NULL UNIQUE,
      event_type text NOT NULL,
      card_id text,
      received_at timestamp NOT NULL DEFAULT now(),
      provider text,
      raw_payload jsonb,
      signature_verified boolean,
      process_status text,
      process_error text,
      processed_at timestamp,
      -- The deferral counters. A provider event naming a card that is not in
      -- virtual_cards YET is parked here rather than dropped: the USD card lost that
      -- race by 86 ms and its $1.00 creation credit was lost with it.
      deferred_attempts integer NOT NULL DEFAULT 0,
      next_attempt_at timestamp
    );

    CREATE TABLE card_transactions (
      id serial PRIMARY KEY,
      card_id text NOT NULL,
      user_id varchar NOT NULL,
      amount numeric(10,4) NOT NULL,
      currency text NOT NULL,
      type text NOT NULL,
      status text NOT NULL DEFAULT 'SUCCESS',
      description text,
      provider_ref text,
      provider_name text,
      provider_transaction_id text,
      provider_reference text,
      provider_event_type text,
      -- The merchant fields the handler now records. Present here because drizzle
      -- selects every column the schema declares, so a table missing them fails
      -- reads as well as writes.
      merchant_name text,
      merchant_key text,
      merchant_mcc text,
      merchant_mid text,
      merchant_city text,
      merchant_country text,
      -- Recurrence, added with migrate_recurring_charges.ts. Same reason as the
      -- merchant columns above: drizzle selects every column the schema declares, so a
      -- table without these fails reads as well as writes.
      provider_category text,
      is_recurring boolean NOT NULL DEFAULT FALSE,
      recurring_reason text,
      source_amount_ngn numeric(14,2),
      fx_rate numeric(14,4),
      fx_base_rate numeric(14,4),
      fx_markup_rate numeric(10,6),
      fx_spread_ngn numeric(14,2),
      funding_settled_at timestamp,
      funding_balance_applied_at timestamp,
      funding_balance_reversed_at timestamp,
      reversed_at timestamp,
      reversed_by text,
      created_at timestamp DEFAULT now()
    );
    CREATE UNIQUE INDEX card_transactions_funding_provider_txn_idx
      ON card_transactions (card_id, (COALESCE(provider_transaction_id, provider_ref)))
      WHERE
        (provider_event_type = 'FUNDING' AND provider_transaction_id IS NOT NULL)
        OR (
          provider_event_type IS NULL
          AND provider_name IS NULL
          AND provider_transaction_id IS NULL
          AND provider_ref IS NOT NULL
          AND (
            source_amount_ngn IS NOT NULL
            OR description LIKE 'Refund of tx #% to card:%'
          )
          AND type = 'CREDIT'
        );

    /*
     * The discovered merchant catalogue.
     *
     * recordMerchantSighting upserts here on every card purchase. It swallows its
     * own errors by design - a missing logo must never lose a record of a customer's
     * money moving - so omitting this table would NOT fail any test. It would just
     * mean the sighting path silently did nothing while looking exercised, which is
     * the more expensive kind of gap.
     *
     * (No backticks in this comment: it lives inside a template literal, and one
     * would terminate the string.)
     */
    CREATE TABLE card_merchants (
      id serial PRIMARY KEY,
      merchant_key text NOT NULL,
      label text NOT NULL,
      sample_descriptor text,
      mcc text,
      domain text,
      logo_url text,
      logo_url_dark text,
      logo_checked_at timestamp,
      logo_ok boolean,
      resolution_source text,
      resolution_score numeric(10,2),
      resolved_at timestamp,
      review_needed boolean NOT NULL DEFAULT false,
      mark text,
      bg_color text,
      fg_color text,
      seen_count integer NOT NULL DEFAULT 1,
      last_seen_at timestamp DEFAULT now(),
      is_active boolean NOT NULL DEFAULT true,
      updated_by varchar,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    -- Required, not decorative: the upsert is ON CONFLICT (merchant_key) and
    -- Postgres rejects that outright without a matching unique index.
    CREATE UNIQUE INDEX card_merchants_merchant_key_idx ON card_merchants (merchant_key);

    /*
     * The tables the transaction handler now reaches into: a DECLINED event records a
     * failure, and a WITHDRAW settlement resolves a pending withdrawal and credits a
     * wallet. They were absent, which meant those deliveries were failing on a missing
     * relation and being answered 503 while the assertions — which only looked at
     * card_transactions — still passed.
     */
    CREATE TABLE wallets (
      id serial PRIMARY KEY,
      user_id text NOT NULL UNIQUE,
      balance numeric(10,2) NOT NULL DEFAULT '0.00',
      currency text NOT NULL DEFAULT 'NGN'
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL DEFAULT gen_random_uuid(),
      gateway_transaction_reference text,
      from_wallet_id integer,
      to_wallet_id integer,
      amount numeric(10,2) NOT NULL,
      available_balance_before numeric(12,2),
      available_balance_after numeric(12,2),
      type text NOT NULL,
      direction text,
      status text NOT NULL DEFAULT 'completed',
      note text,
      created_at timestamp DEFAULT now(),
      assigned_admin_id text,
      transfer_note text,
      bill_provider text,
      reconciliation_status         text,
      last_requery_at               timestamp,
      requery_attempts              integer NOT NULL DEFAULT 0,
      provider_status               text,
      reconciliation_note           text,
      meter_token                   text,
      meter_token_at                timestamp
    );
    CREATE TABLE card_settings (
      id serial PRIMARY KEY, key text NOT NULL UNIQUE, value text NOT NULL,
      description text, updated_at timestamp, updated_by text
    );
    CREATE TABLE card_failures (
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
    );
    CREATE UNIQUE INDEX card_failures_provider_event_idx
      ON card_failures (provider, provider_event_key);
    CREATE TABLE card_withdrawals (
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
      provider_transaction_id text,
      provider_ref text,
      provider_auth_reference text,
      card_transaction_id integer,
      wallet_transaction_id integer,
      failure_reason text,
      confirmed_at timestamp,
      failed_at timestamp,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX card_withdrawals_one_pending_per_card_idx
      ON card_withdrawals (card_id) WHERE status = 'PENDING';
    CREATE UNIQUE INDEX card_withdrawals_provider_txn_idx
      ON card_withdrawals (provider, provider_transaction_id)
      WHERE provider_transaction_id IS NOT NULL;

    INSERT INTO users (id) VALUES ('${USER_ID}');
    INSERT INTO wallets (user_id, balance) VALUES ('${USER_ID}', '0.00');
    INSERT INTO virtual_cards (user_id, card_id, currency, status, provider, balance)
    VALUES ('${USER_ID}', '${CARD_ID}', 'USD', 'active', 'swerv', '10.00');
  `);
}

beforeAll(resetDb);
beforeEach(async () => {
  await resetDb();
  reconcileCalls.length = 0;
  securityEvents.length = 0;
  getCardCalls.length = 0;
  getCardResult = null;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

function makeReq(body: unknown, headers: Record<string, unknown> = {}) {
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  return {
    body,
    rawBody: raw,
    headers: { "x-swerv-secret": process.env.SWERV_WEBHOOK_SECRET, ...headers },
  } as never;
}

function makeRes() {
  const captured = { status: 200, body: undefined as unknown, headersSent: false };
  const res = {
    get headersSent() {
      return captured.headersSent;
    },
    status(code: number) {
      captured.status = code;
      return res;
    },
    json(payload: unknown) {
      captured.body = payload;
      captured.headersSent = true;
      return res;
    },
  };
  return { res: res as never, captured };
}

const transactionEvent = (over: Record<string, unknown> = {}) => ({
  event: "card.transaction",
  data: {
    id: "txn_1",
    card_id: CARD_ID,
    reference: "ref_abc",
    amount: 1250,
    charges: 0,
    status: "APPROVED",
    type: "DEBIT",
    category: "Transaction",
    currency: "USD",
    merchant_name: "Google Inc",
    created_at: "2026-08-31T10:00:00Z",
    updated_at: "2026-08-31T10:00:00Z",
    ...over,
  },
});

async function rows(sql: string): Promise<Record<string, unknown>[]> {
  const result = await client.query(sql);
  return result.rows as Record<string, unknown>[];
}

describe("authentication", () => {
  it("rejects a delivery with no shared secret and processes nothing", async () => {
    const { res, captured } = makeRes();
    await handleSwervWebhook(makeReq(transactionEvent(), { "x-swerv-secret": undefined }), res);

    expect(captured.status).toBe(401);
    expect(await rows("SELECT * FROM card_webhook_events")).toHaveLength(0);
    expect(await rows("SELECT * FROM card_transactions")).toHaveLength(0);
  });

  it("rejects a wrong shared secret", async () => {
    const { res, captured } = makeRes();
    await handleSwervWebhook(makeReq(transactionEvent(), { "x-swerv-secret": "nope" }), res);
    expect(captured.status).toBe(401);
  });

  it("records a rejected delivery as a security event, so probing is visible", async () => {
    const { res } = makeRes();
    await handleSwervWebhook(makeReq(transactionEvent(), { "x-swerv-secret": "nope" }), res);
    expect(securityEvents.map((e) => e.type)).toContain("webhook_signature_fail");
  });

  it("accepts a financial event on the shared secret alone, with no signature", async () => {
    const { res, captured } = makeRes();
    await handleSwervWebhook(makeReq(transactionEvent()), res);

    expect(captured.status).toBe(200);
    expect(await rows("SELECT * FROM card_webhook_events")).toHaveLength(1);
  });

  it("reads the secret from X-SWERV-SECRET specifically", async () => {
    const { res, captured } = makeRes();
    await handleSwervWebhook(
      makeReq(transactionEvent(), {
        "x-swerv-secret": undefined,
        "x-swerv-token": process.env.SWERV_WEBHOOK_SECRET,
        authorization: `Bearer ${process.env.SWERV_WEBHOOK_SECRET}`,
      }),
      res,
    );

    expect(captured.status).toBe(401);
    expect(await rows("SELECT * FROM card_webhook_events")).toHaveLength(0);
  });

  it("is case-insensitive about the header name, because Node lowercases them", async () => {
    const { res, captured } = makeRes();
    await handleSwervWebhook(
      makeReq(transactionEvent(), {
        "x-swerv-secret": undefined,
        "X-SWERV-SECRET": process.env.SWERV_WEBHOOK_SECRET,
      }),
      res,
    );

    expect(captured.status).toBe(200);
  });

  it("distinguishes an unset secret from a wrong one, so a config gap is not alerted as a probe", async () => {
    const original = process.env.SWERV_WEBHOOK_SECRET;
    delete process.env.SWERV_WEBHOOK_SECRET;
    try {
      const { res, captured } = makeRes();
      await handleSwervWebhook(makeReq(transactionEvent()), res);
      expect(captured.status).toBe(401);
      expect(securityEvents.map((e) => e.type)).toContain("webhook_secret_missing");
      expect(securityEvents.map((e) => e.type)).not.toContain("webhook_signature_fail");
    } finally {
      process.env.SWERV_WEBHOOK_SECRET = original;
    }
  });

  it("accepts a correctly signed contactless activation", async () => {
    const body = {
      event: "card.contactless.activation",
      id: "evt_1",
      data: { customer_id: "cus_1", email: "a@b.co", activation_code: "328893" },
    };
    const rawBody = JSON.stringify(body);
    const ts = Math.floor(Date.now() / 1000);
    const digest = createHmac("sha256", process.env.SWERV_WEBHOOK_SIGNING_KEY!)
      .update(`${ts}.${rawBody}`)
      .digest("hex");

    const { res, captured } = makeRes();
    await handleSwervWebhook(
      makeReq(body, {
        "x-swerv-event": "card.contactless.activation",
        "x-swerv-timestamp": String(ts),
        "x-swerv-signature": `t=${ts},v1=${digest}`,
      }),
      res,
    );

    expect(captured.status).toBe(200);
  });

  it("rejects a contactless activation that only carries the shared secret", async () => {
    const body = {
      event: "card.contactless.activation",
      id: "evt_1",
      data: { activation_code: "328893" },
    };
    const { res, captured } = makeRes();
    await handleSwervWebhook(makeReq(body), res);
    expect(captured.status).toBe(401);
  });
});

describe("idempotency", () => {
  it("processes a transaction event once", async () => {
    const { res, captured } = makeRes();
    await handleSwervWebhook(makeReq(transactionEvent()), res);

    expect(captured.status).toBe(200);
    expect(await rows("SELECT * FROM card_transactions")).toHaveLength(1);
    const events = await rows("SELECT * FROM card_webhook_events");
    expect(events).toHaveLength(1);
    expect(events[0].process_status).toBe("processed");
  });

  it("has no second effect when the identical delivery is replayed", async () => {
    const event = transactionEvent();

    const first = makeRes();
    await handleSwervWebhook(makeReq(event), first.res);
    const second = makeRes();
    await handleSwervWebhook(makeReq(event), second.res);

    expect(second.captured.status).toBe(200);
    expect(second.captured.body).toMatchObject({ duplicate: true });
    expect(await rows("SELECT * FROM card_transactions")).toHaveLength(1);
    expect(await rows("SELECT * FROM card_webhook_events")).toHaveLength(1);
  });

  it("lets exactly one of two concurrent identical deliveries through", async () => {
    const event = transactionEvent();
    const a = makeRes();
    const b = makeRes();

    await Promise.all([
      handleSwervWebhook(makeReq(event), a.res),
      handleSwervWebhook(makeReq(event), b.res),
    ]);

    expect(await rows("SELECT * FROM card_transactions")).toHaveLength(1);
    const duplicates = [a.captured.body, b.captured.body].filter(
      (body) => (body as { duplicate?: boolean })?.duplicate,
    );
    expect(duplicates).toHaveLength(1);
  });

  it("records BOTH an APPROVED and a later REVERSE for the same reference", async () => {
    await handleSwervWebhook(makeReq(transactionEvent({ status: "APPROVED" })), makeRes().res);
    await handleSwervWebhook(
      makeReq(transactionEvent({ status: "REVERSE", updated_at: "2026-08-31T11:00:00Z" })),
      makeRes().res,
    );

    const txns = await rows("SELECT status FROM card_transactions ORDER BY id");
    expect(txns).toHaveLength(2);
    expect(txns.map((t) => t.status)).toEqual(["SUCCESS", "REVERSED"]);
  });

  it("records a DECLINED attempt separately from an APPROVED one", async () => {
    await handleSwervWebhook(makeReq(transactionEvent({ status: "APPROVED" })), makeRes().res);
    await handleSwervWebhook(
      makeReq(transactionEvent({ status: "DECLINED", updated_at: "2026-08-31T11:00:00Z" })),
      makeRes().res,
    );
    expect(await rows("SELECT * FROM card_transactions")).toHaveLength(2);
  });

  it("preserves the raw event and marks the outcome for audit", async () => {
    await handleSwervWebhook(makeReq(transactionEvent()), makeRes().res);

    const [row] = await rows("SELECT * FROM card_webhook_events");
    expect(row.provider).toBe("swerv");
    expect(row.event_type).toBe("card.transaction");
    expect(row.card_id).toBe(CARD_ID);
    expect(row.signature_verified).toBe(true);
    expect(row.processed_at).not.toBeNull();
    expect(JSON.stringify(row.raw_payload)).toContain("ref_abc");
  });
});

describe("transaction recording", () => {
  it("stores the provider reference, amount, status and merchant", async () => {
    await handleSwervWebhook(makeReq(transactionEvent()), makeRes().res);

    const [txn] = await rows("SELECT * FROM card_transactions");
    expect(txn.provider_ref).toBe("ref_abc");
    expect(Number(txn.amount)).toBe(12.5);
    expect(txn.currency).toBe("USD");
    expect(txn.type).toBe("DEBIT");
    expect(txn.status).toBe("SUCCESS");
    expect(String(txn.description)).toContain("Google Inc");
  });

  it("records a FUNDING category as a credit to the card", async () => {
    await handleSwervWebhook(
      makeReq(transactionEvent({ category: "FUNDING", type: "CREDIT", reference: "ref_fund" })),
      makeRes().res,
    );
    const [txn] = await rows("SELECT * FROM card_transactions");
    expect(txn.type).toBe("CREDIT");
  });

  it("stores the structured merchant fields instead of discarding them", async () => {
    await handleSwervWebhook(
      makeReq(
        transactionEvent({
          merchant_name: "POS-NETFLIX-US",
          merchant_mcc: "5815",
          merchant_mid: "MID12345",
          merchant_city: "LOS GATOS",
          merchant_country: "US",
        }),
      ),
      makeRes().res,
    );

    const [txn] = await rows("SELECT * FROM card_transactions");
    expect(txn.merchant_name).toBe("POS-NETFLIX-US");
    expect(txn.merchant_mcc).toBe("5815");
    expect(txn.merchant_mid).toBe("MID12345");
    expect(txn.merchant_city).toBe("LOS GATOS");
    expect(txn.merchant_country).toBe("US");
    expect(txn.merchant_key).toBe("netflix");
  });

  it("registers the merchant so its logo can be resolved later", async () => {
    await handleSwervWebhook(
      makeReq(transactionEvent({ merchant_name: "POS-NETFLIX-US", merchant_mcc: "5815" })),
      makeRes().res,
    );

    const [merchant] = await rows("SELECT * FROM card_merchants");
    expect(merchant.merchant_key).toBe("netflix");
    expect(merchant.label).toBe("Netflix");
    expect(merchant.sample_descriptor).toBe("POS-NETFLIX-US");
    expect(merchant.mark).toBe("NE");
    expect(String(merchant.bg_color)).toMatch(/^#[0-9A-Fa-f]{6}$/);
    expect(merchant.domain).toBeNull();
    expect(merchant.resolved_at).toBeNull();
  });

  it("counts repeat visits to one merchant without duplicating the row", async () => {
    for (const reference of ["r1", "r2", "r3"]) {
      await handleSwervWebhook(
        makeReq(transactionEvent({ merchant_name: "NETFLIX.COM", reference, id: reference })),
        makeRes().res,
      );
    }
    const merchants = await rows("SELECT * FROM card_merchants");
    expect(merchants).toHaveLength(1);
    expect(Number(merchants[0].seen_count)).toBe(3);
  });

  it("does NOT overwrite an operator's corrected label on the next purchase", async () => {
    await handleSwervWebhook(
      makeReq(transactionEvent({ merchant_name: "POS-NETFLIX-US" })),
      makeRes().res,
    );
    await client.exec(
      `UPDATE card_merchants SET label = 'Netflix Inc', resolution_source = 'operator' WHERE merchant_key = 'netflix';`,
    );
    await handleSwervWebhook(
      makeReq(transactionEvent({ merchant_name: "POS-NETFLIX-US", reference: "r2", id: "r2" })),
      makeRes().res,
    );

    const [merchant] = await rows("SELECT * FROM card_merchants");
    expect(merchant.label).toBe("Netflix Inc");
    expect(merchant.resolution_source).toBe("operator");
  });

  it("creates no merchant row for a descriptor with no merchant in it", async () => {
    await handleSwervWebhook(
      makeReq(transactionEvent({ merchant_name: "POS 1234567 LAGOS" })),
      makeRes().res,
    );

    expect(await rows("SELECT * FROM card_merchants")).toHaveLength(0);
    const [txn] = await rows("SELECT * FROM card_transactions");
    expect(txn.merchant_name).toBe("POS 1234567 LAGOS");
    expect(txn.merchant_key).toBeNull();
  });

  it("still records the transaction when the merchant catalogue is unavailable", async () => {
    await client.exec(`DROP TABLE card_merchants;`);

    const { res, captured } = makeRes();
    await handleSwervWebhook(makeReq(transactionEvent({ merchant_name: "NETFLIX.COM" })), res);

    expect(captured.status).toBe(200);
    const [txn] = await rows("SELECT * FROM card_transactions");
    expect(txn.merchant_name).toBe("NETFLIX.COM");
    expect(txn.merchant_key).toBe("netflix");
  });

  it("records a provider charge as a FEE without recharging the customer", async () => {
    await handleSwervWebhook(
      makeReq({
        event: "card.charges",
        data: {
          card_id: CARD_ID, reference: "chg_1", amount: 50, currency: "USD",
          charge_type: "CARD_DECLINE_FEE", funding_source: "BUSINESS_WALLET", status: "COMPLETED",
        },
      }),
      makeRes().res,
    );

    const [txn] = await rows("SELECT * FROM card_transactions");
    expect(txn.type).toBe("FEE");
    expect(String(txn.description)).toContain("CARD_DECLINE_FEE");
  });

  it("records a fee from Swerv's REAL card.charges payload, nested card and all", async () => {
    await handleSwervWebhook(
      makeReq({
        event: "card.charges",
        id: "evt_123456789",
        data: {
          id: "txn_123456789",
          reference: "ref_mviuNSMKi74vTY8yvfP6nQ",
          amount: 0.3,
          charges: 0,
          fiat_rate: 0,
          detail: "Card transaction charges",
          category: "CARD",
          type: "DEBIT",
          status: "COMPLETED",
          created_at: "2026-07-20T15:30:00Z",
          updated_at: "2026-07-20T15:30:00Z",
          card: {
            id: CARD_ID,
            business_id: "bus_mviuNSMKi74vTY8yvfP6nQ",
            status: "ACTIVE",
            balance: 10,
            created_at: "2026-07-01T09:00:00Z",
            updated_at: "2026-07-20T15:30:00Z",
          },
          charge_type: "CARD_DECLINE_FEE",
          funding_source: "BUSINESS_WALLET",
        },
      }),
      makeRes().res,
    );

    const [txn] = await rows("SELECT * FROM card_transactions");
    expect(txn, "the fee was dropped — the card id was not resolved").toBeDefined();
    expect(txn.type).toBe("FEE");
    expect(txn.card_id).toBe(CARD_ID);
    expect(String(txn.description)).toContain("CARD_DECLINE_FEE");
    expect(String(txn.description)).toContain("BUSINESS_WALLET");

    expect(Number(txn.amount)).toBeCloseTo(0.3, 4);

    expect(String(txn.description)).toContain("wire 0.3");
  });

  it("acknowledges an authorisation without recording a spend", async () => {
    const { res, captured } = makeRes();
    await handleSwervWebhook(
      makeReq({
        event: "card.authorization",
        data: { id: CARD_ID, card_id: CARD_ID, amount: 1000, status: "APPROVED" },
      }),
      res,
    );
    expect(captured.status).toBeLessThan(300);
    expect(await rows("SELECT * FROM card_transactions")).toHaveLength(0);
  });

  it("reconciles a card whose issuance failed instead of leaving it pending", async () => {
    const { res, captured } = makeRes();
    await handleSwervWebhook(
      makeReq({ event: "card.created.failed", data: { id: CARD_ID, card_id: CARD_ID } }),
      res,
    );
    expect(captured.status).toBeLessThan(300);
    expect(JSON.stringify(captured.body ?? {})).not.toContain("unhandled event");
  });

  it("never promotes a failure from a decline fee that does not name its source transaction", async () => {
    await client.query(
      `INSERT INTO card_failures
         (card_id, user_id, provider, provider_event_key, provider_reference, category,
          billability, counts_towards_protection)
       VALUES ($1, $2, 'swerv', 'txn_unrelated', 'chg_collide', 'INSUFFICIENT_FUNDS', 'UNKNOWN', false)`,
      [CARD_ID, USER_ID],
    );

    await handleSwervWebhook(
      makeReq({
        event: "card.charges",
        data: {
          card_id: CARD_ID,
          reference: "chg_collide",
          id: "chg_collide",
          transaction_id: "chg_collide",
          amount: 100,
          currency: "USD",
          charge_type: "CARD_DECLINE_FEE",
          funding_source: "BUSINESS_WALLET",
          status: "COMPLETED",
        },
      }),
      makeRes().res,
    );

    const [failure] = await rows("SELECT * FROM card_failures");
    expect(failure.billability).toBe("UNKNOWN");
    const fees = await rows(
      `SELECT * FROM card_transactions WHERE type = 'FEE' AND description LIKE '%Failed%'`,
    );
    expect(fees).toHaveLength(0);
  });

  it("promotes a failure when the charge event does name its source transaction", async () => {
    await client.query(
      `INSERT INTO card_failures
         (card_id, user_id, provider, provider_event_key, category, billability,
          counts_towards_protection)
       VALUES ($1, $2, 'swerv', 'txn_declined_7', 'INSUFFICIENT_FUNDS', 'UNKNOWN', false)`,
      [CARD_ID, USER_ID],
    );

    await handleSwervWebhook(
      makeReq({
        event: "card.charges",
        data: {
          card_id: CARD_ID,
          reference: "chg_9",
          amount: 100,
          currency: "USD",
          charge_type: "CARD_DECLINE_FEE",
          funding_source: "BUSINESS_WALLET",
          status: "COMPLETED",
          source_transaction_id: "txn_declined_7",
        },
      }),
      makeRes().res,
    );

    const [failure] = await rows("SELECT * FROM card_failures");
    expect(failure.billability).toBe("BILLABLE");
  });

  it("DEFERS an event for a card that is not in virtual_cards, rather than dropping it", async () => {
    const { res, captured } = makeRes();
    await handleSwervWebhook(makeReq(transactionEvent({ card_id: "card_unknown" })), res);

    expect(captured.status).toBe(200);
    expect(await rows("SELECT * FROM card_transactions")).toHaveLength(0);
    const [row] = await rows("SELECT * FROM card_webhook_events");
    expect(row.process_status).toBe("deferred");
    expect(row.next_attempt_at).not.toBeNull();
  });

  it("converts amounts from the smallest currency unit", async () => {
    await handleSwervWebhook(makeReq(transactionEvent({ amount: 1250 })), makeRes().res);
    const [txn] = await rows("SELECT * FROM card_transactions");
    expect(Number(txn.amount)).toBe(12.5);
  });

  it("honours the major-unit override", async () => {
    process.env.SWERV_AMOUNT_UNIT = "major";
    try {
      await handleSwervWebhook(makeReq(transactionEvent({ amount: 12.5 })), makeRes().res);
      const [txn] = await rows("SELECT * FROM card_transactions");
      expect(Number(txn.amount)).toBe(12.5);
    } finally {
      delete process.env.SWERV_AMOUNT_UNIT;
    }
  });
});

describe("card.updated refreshes the balance from the issuer's own figure", () => {
  it("writes the reported balance and stamps the sync time", async () => {
    await handleSwervWebhook(
      makeReq({
        event: "card.updated",
        data: { id: CARD_ID, balance: 7525, status: "ACTIVE", updated_at: "2026-08-31T10:00:00Z" },
      }),
      makeRes().res,
    );

    const [card] = await rows(`SELECT * FROM virtual_cards WHERE card_id = '${CARD_ID}'`);
    expect(Number(card.balance)).toBe(75.25);
    expect(card.provider_status).toBe("ACTIVE");
    expect(card.status_synced_at).not.toBeNull();
  });

  it("writes no card_transactions row, because the transaction event does that", async () => {
    await handleSwervWebhook(
      makeReq({ event: "card.updated", data: { id: CARD_ID, balance: 7525 } }),
      makeRes().res,
    );
    expect(await rows("SELECT * FROM card_transactions")).toHaveLength(0);
  });

  it("ignores an update with no numeric balance rather than zeroing the card", async () => {
    await handleSwervWebhook(
      makeReq({ event: "card.updated", data: { id: CARD_ID, status: "ACTIVE" } }),
      makeRes().res,
    );
    const [card] = await rows(`SELECT * FROM virtual_cards WHERE card_id = '${CARD_ID}'`);
    expect(Number(card.balance)).toBe(10);
  });
});

describe("state events delegate to the reconciler", () => {
  it.each(["card.created", "card.freezed", "card.unfreezed", "card.terminated"])(
    "%s reconciles against the issuer rather than trusting the payload",
    async (event) => {
      await handleSwervWebhook(
        makeReq({ event, data: { id: CARD_ID, status: "STATUS", updated_at: `${event}-t` } }),
        makeRes().res,
      );
      expect(reconcileCalls).toEqual([CARD_ID]);
    },
  );

  it("does not reconcile a card PulsePay does not hold", async () => {
    await handleSwervWebhook(
      makeReq({ event: "card.freezed", data: { id: "card_unknown", updated_at: "t" } }),
      makeRes().res,
    );
    expect(reconcileCalls).toHaveLength(0);
  });
});

describe("contactless activation", () => {
  it("never persists the activation code", async () => {
    const body = {
      event: "card.contactless.activation",
      id: "evt_1",
      data: { customer_id: "cus_1", email: "a@b.co", activation_code: "328893" },
    };
    const rawBody = JSON.stringify(body);
    const ts = Math.floor(Date.now() / 1000);
    const digest = createHmac("sha256", process.env.SWERV_WEBHOOK_SIGNING_KEY!)
      .update(`${ts}.${rawBody}`)
      .digest("hex");

    await handleSwervWebhook(
      makeReq(body, {
        "x-swerv-event": "card.contactless.activation",
        "x-swerv-timestamp": String(ts),
        "x-swerv-signature": `t=${ts},v1=${digest}`,
      }),
      makeRes().res,
    );

    const stored = JSON.stringify(await rows("SELECT * FROM card_webhook_events"));
    expect(stored).not.toContain("328893");
    expect(stored).toContain("[redacted]");
  });
});

describe("failure behaviour", () => {
  it("answers 200 and records the failure when processing throws", async () => {
    const { res, captured } = makeRes();
    await handleSwervWebhook(
      makeReq({
        event: "card.transaction",
        data: { card_id: CARD_ID, reference: "ref_bad", amount: "not-a-number", status: "APPROVED" },
      }),
      res,
    );

    expect(captured.status).toBe(200);
    expect(captured.body).toMatchObject({ result: "failed" });
    const [row] = await rows("SELECT * FROM card_webhook_events");
    expect(row.process_status).toBe("failed");
    expect(row.process_error).not.toBeNull();
  });

  it("does not reprocess an event that previously failed", async () => {
    const bad = {
      event: "card.transaction",
      data: { card_id: CARD_ID, reference: "ref_bad", amount: "not-a-number", status: "APPROVED" },
    };
    await handleSwervWebhook(makeReq(bad), makeRes().res);
    const second = makeRes();
    await handleSwervWebhook(makeReq(bad), second.res);
    expect(second.captured.body).toMatchObject({ duplicate: true });
  });

  it("ignores an authenticated event with no event name", async () => {
    const { res, captured } = makeRes();
    await handleSwervWebhook(makeReq({ data: { id: CARD_ID } }), res);
    expect(captured.status).toBe(200);
    expect(await rows("SELECT * FROM card_webhook_events")).toHaveLength(0);
  });

  it("marks an unknown event type ignored rather than failing", async () => {
    await handleSwervWebhook(
      makeReq({ event: "card.something.new", data: { id: CARD_ID, updated_at: "t" } }),
      makeRes().res,
    );
    const [row] = await rows("SELECT * FROM card_webhook_events");
    expect(row.process_status).toBe("ignored");
  });
});

describe("processSwervEvent is directly drivable", () => {
  it("reports an ignored outcome for an unhandled event", async () => {
    const outcome = await processSwervEvent("card.wobble", { event: "card.wobble", data: {} });
    expect(outcome.status).toBe("ignored");
  });

  it("never leaks the contactless code in its outcome, even when driven directly", async () => {
    const outcome = await processSwervEvent("card.contactless.activation", {
      event: "card.contactless.activation",
      data: { activation_code: "999999" },
    });
    expect(outcome.status).toBe("ignored");
    expect(JSON.stringify(outcome)).not.toContain("999999");
  });
});

describe("a Swerv event must not act on another issuer's card", () => {
  beforeEach(async () => {
    await client.exec(`
      INSERT INTO virtual_cards (user_id, card_id, currency, status, provider, balance)
      VALUES ('${USER_ID}', 'card_other_issuer_1', 'USD', 'active', 'psb', '10.00');
    `);
  });

  it("refuses to record a transaction against another issuer's card, and does NOT defer it", async () => {
    await handleSwervWebhook(makeReq(transactionEvent({ card_id: "card_other_issuer_1" })), makeRes().res);

    expect(await rows("SELECT * FROM card_transactions")).toHaveLength(0);
    const [row] = await rows("SELECT * FROM card_webhook_events");
    expect(row.process_status).toBe("ignored");
    expect(String(row.process_error)).toContain("another issuer");
    expect(row.next_attempt_at).toBeNull();
  });

  it("refuses to reconcile another issuer's card", async () => {
    await handleSwervWebhook(
      makeReq({ event: "card.freezed", data: { id: "card_other_issuer_1", updated_at: "t" } }),
      makeRes().res,
    );
    expect(reconcileCalls).toHaveLength(0);
  });

  it("refuses to rewrite another issuer's card's balance", async () => {
    await handleSwervWebhook(
      makeReq({ event: "card.updated", data: { id: "card_other_issuer_1", balance: 99900 } }),
      makeRes().res,
    );
    const [card] = await rows(`SELECT * FROM virtual_cards WHERE card_id = 'card_other_issuer_1'`);
    expect(Number(card.balance)).toBe(10);
  });

  it("still accepts an event for a legacy card with no recorded issuer", async () => {
    await client.exec(`
      INSERT INTO virtual_cards (user_id, card_id, currency, status, provider, balance)
      VALUES ('${USER_ID}', 'card_legacy_1', 'USD', 'active', NULL, '10.00');
    `);
    await handleSwervWebhook(makeReq(transactionEvent({ card_id: "card_legacy_1" })), makeRes().res);
    expect(await rows("SELECT * FROM card_transactions")).toHaveLength(1);
  });
});

describe("the card balance follows settled transactions", () => {
  it("debits the card on an approved spend", async () => {
    await handleSwervWebhook(makeReq(transactionEvent({ amount: 400, status: "APPROVED" })), makeRes().res);
    const [card] = await rows(`SELECT * FROM virtual_cards WHERE card_id = '${CARD_ID}'`);
    expect(Number(card.balance)).toBe(6);
  });

  it("keeps an approved funding pending, then credits its completed transition exactly once", async () => {
    await client.exec(`
      CREATE TABLE card_balance_write_audit (id serial PRIMARY KEY);
      CREATE FUNCTION audit_card_balance_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO card_balance_write_audit DEFAULT VALUES;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER audit_card_balance_write
        AFTER UPDATE OF balance ON virtual_cards
        FOR EACH ROW EXECUTE FUNCTION audit_card_balance_write();
    `);
    const pending = transactionEvent({
      amount: 500,
      category: "FUNDING",
      type: "CREDIT",
      status: "APPROVED",
      transaction_id: "txn_pending_then_success",
      reference: "ref_pending_then_success",
    });
    const success = transactionEvent({
      amount: 500,
      category: "FUNDING",
      type: "CREDIT",
      status: "COMPLETED",
      transaction_id: "txn_pending_then_success",
      reference: "ref_pending_then_success",
      card_balance: 1500,
    });

    await processSwervEvent("card.transaction", pending);
    expect(Number((await rows(`SELECT balance FROM virtual_cards WHERE card_id = '${CARD_ID}'`))[0].balance)).toBe(10);
    expect(
      (await rows(
        "SELECT status FROM card_transactions WHERE provider_transaction_id = 'txn_pending_then_success'",
      ))[0].status,
    ).toBe("PENDING");

    await processSwervEvent("card.transaction", success);
    await processSwervEvent("card.transaction", success);

    const [card] = await rows(`SELECT * FROM virtual_cards WHERE card_id = '${CARD_ID}'`);
    expect(Number(card.balance)).toBe(15);
    const ledger = await rows(
      `SELECT status, funding_settled_at, funding_balance_applied_at
         FROM card_transactions
        WHERE provider_transaction_id = 'txn_pending_then_success'`,
    );
    expect(ledger).toHaveLength(1);
    expect(ledger[0].status).toBe("SUCCESS");
    expect(ledger[0].funding_settled_at).toBeTruthy();
    expect(ledger[0].funding_balance_applied_at).toBeTruthy();
    expect(await rows("SELECT id FROM card_balance_write_audit")).toHaveLength(1);
  });

  it("does NOT credit a funding this server already recorded synchronously", async () => {
    await client.exec(`
      INSERT INTO card_transactions (
        card_id, user_id, amount, currency, type, status, description, provider_ref,
        source_amount_ngn, fx_rate, fx_base_rate, fx_markup_rate, fx_spread_ngn
      )
      VALUES (
        '${CARD_ID}', '${USER_ID}', '5.0000', 'USD', 'CREDIT', 'SUCCESS',
        'Fund from wallet', 'txn_sync_fund', '8000.00', '1600.0000', '1580.0000',
        '0.012658', '100.00'
      );
    `);
    const before = await rows(`SELECT balance FROM virtual_cards WHERE card_id = '${CARD_ID}'`);

    await handleSwervWebhook(
      makeReq(
        transactionEvent({
          amount: 500,
          category: "FUNDING",
          type: "CREDIT",
          status: "COMPLETED",
          transaction_id: "txn_sync_fund",
        }),
      ),
      makeRes().res,
    );

    const after = await rows(`SELECT balance FROM virtual_cards WHERE card_id = '${CARD_ID}'`);
    expect(Number(after[0].balance)).toBe(Number(before[0].balance));

    const ledger = await rows(
      `SELECT id, provider_transaction_id, funding_balance_applied_at
         FROM card_transactions
        WHERE card_id = '${CARD_ID}' AND provider_ref = 'txn_sync_fund'`,
    );
    expect(ledger.length).toBe(1);
    expect(ledger[0].provider_transaction_id).toBe("txn_sync_fund");
    expect(ledger[0].funding_balance_applied_at).toBeTruthy();
  });

  it("preserves distinct fundings that reuse one provider reference", async () => {
    for (const transactionId of ["txn_reference_reuse_a", "txn_reference_reuse_b"]) {
      await handleSwervWebhook(
        makeReq(
          transactionEvent({
            amount: 500,
            category: "FUNDING",
            type: "CREDIT",
            status: "COMPLETED",
            transaction_id: transactionId,
            reference: "ref_shared_reconciliation_value",
          }),
        ),
        makeRes().res,
      );
    }

    const unidentifiedA = transactionEvent({
      amount: 200,
      category: "FUNDING",
      type: "CREDIT",
      status: "COMPLETED",
      transaction_id: undefined,
      reference: "ref_unidentified_shared",
      updated_at: "2026-09-09T12:00:00Z",
    });
    const unidentifiedB = transactionEvent({
      amount: 300,
      category: "FUNDING",
      type: "CREDIT",
      status: "COMPLETED",
      transaction_id: undefined,
      reference: "ref_unidentified_shared",
      card_balance: 1300,
      updated_at: "2026-09-09T12:01:00Z",
    });
    await handleSwervWebhook(makeReq(unidentifiedA), makeRes().res);
    await handleSwervWebhook(makeReq(unidentifiedB), makeRes().res);
    const duplicate = makeRes();
    await handleSwervWebhook(makeReq(unidentifiedA), duplicate.res);

    const [card] = await rows(`SELECT balance FROM virtual_cards WHERE card_id = '${CARD_ID}'`);
    expect(Number(card.balance)).toBe(20);
    expect(
      await rows(
        `SELECT id FROM card_transactions WHERE provider_reference = 'ref_shared_reconciliation_value'`,
      ),
    ).toHaveLength(2);
    const unidentifiedRows = await rows(
      `SELECT status, funding_settled_at, funding_balance_applied_at
         FROM card_transactions
        WHERE provider_reference = 'ref_unidentified_shared'`,
    );
    expect(unidentifiedRows).toHaveLength(2);
    expect(unidentifiedRows.every((row) => row.status === "PENDING")).toBe(true);
    expect(unidentifiedRows.every((row) => row.funding_settled_at == null)).toBe(true);
    expect(unidentifiedRows.every((row) => row.funding_balance_applied_at == null)).toBe(true);
    expect(duplicate.captured.body).toMatchObject({ duplicate: true });
  });

  it("does not let the funding dedupe suppress a card SPEND that reuses an id", async () => {
    await client.exec(`
      INSERT INTO card_transactions (card_id, user_id, amount, currency, type, status, description, provider_ref)
      VALUES ('${CARD_ID}', '${USER_ID}', '4.0000', 'USD', 'DEBIT', 'SUCCESS', 'A spend', 'txn_shared_id');
    `);
    await handleSwervWebhook(
      makeReq(transactionEvent({ amount: 400, status: "APPROVED", transaction_id: "txn_shared_id" })),
      makeRes().res,
    );
    const [card] = await rows(`SELECT balance FROM virtual_cards WHERE card_id = '${CARD_ID}'`);
    expect(Number(card.balance)).toBe(6);
  });

  it("returns money to the card on a reversal", async () => {
    await handleSwervWebhook(
      makeReq(transactionEvent({ amount: 400, status: "REVERSE" })),
      makeRes().res,
    );
    const [card] = await rows(`SELECT * FROM virtual_cards WHERE card_id = '${CARD_ID}'`);
    expect(Number(card.balance)).toBe(14);
  });

  it("removes an applied funding exactly once when reversal has no card balance snapshot", async () => {
    const identity = {
      amount: 500,
      category: "FUNDING",
      type: "CREDIT",
      transaction_id: "txn_funding_reversed_relative",
      reference: "ref_funding_reversed_relative",
    };

    await processSwervEvent(
      "card.transaction",
      transactionEvent({ ...identity, status: "COMPLETED" }),
    );
    expect(
      Number((await rows(`SELECT balance FROM virtual_cards WHERE card_id = '${CARD_ID}'`))[0].balance),
    ).toBe(15);

    const reversed = await processSwervEvent(
      "card.transaction",
      transactionEvent({ ...identity, status: "REVERSE" }),
    );
    await processSwervEvent(
      "card.transaction",
      transactionEvent({ ...identity, status: "REVERSE" }),
    );

    expect(
      Number((await rows(`SELECT balance FROM virtual_cards WHERE card_id = '${CARD_ID}'`))[0].balance),
    ).toBe(10);
    const [ledger] = await rows(
      `SELECT status, funding_balance_applied_at, funding_balance_reversed_at
         FROM card_transactions
        WHERE provider_transaction_id = 'txn_funding_reversed_relative'`,
    );
    expect(ledger.status).toBe("REVERSED");
    expect(ledger.funding_balance_applied_at).toBeTruthy();
    expect(ledger.funding_balance_reversed_at).toBeTruthy();
    expect(reversed.note).toContain("prior funding credit removed");
  });

  it("claims an applied funding reversal once and uses its authoritative balance snapshot", async () => {
    const identity = {
      amount: 500,
      category: "FUNDING",
      type: "CREDIT",
      transaction_id: "txn_funding_reversed_snapshot",
      reference: "ref_funding_reversed_snapshot",
    };

    await processSwervEvent(
      "card.transaction",
      transactionEvent({ ...identity, status: "COMPLETED" }),
    );
    const reversed = await processSwervEvent(
      "card.transaction",
      transactionEvent({ ...identity, status: "REVERSE", card_balance: 700 }),
    );
    await processSwervEvent(
      "card.transaction",
      transactionEvent({ ...identity, status: "REVERSE", card_balance: 300 }),
    );

    expect(
      Number((await rows(`SELECT balance FROM virtual_cards WHERE card_id = '${CARD_ID}'`))[0].balance),
    ).toBe(7);
    const [ledger] = await rows(
      `SELECT funding_balance_reversed_at FROM card_transactions
        WHERE provider_transaction_id = 'txn_funding_reversed_snapshot'`,
    );
    expect(ledger.funding_balance_reversed_at).toBeTruthy();
    expect(reversed.note).toContain("issuer balance snapshot applied");
  });

  it("does not apply a reversal before success and blocks a later success", async () => {
    await client.exec(`
      CREATE TABLE terminal_balance_write_audit (id serial PRIMARY KEY);
      CREATE FUNCTION audit_terminal_balance_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO terminal_balance_write_audit DEFAULT VALUES;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER audit_terminal_balance_write
        AFTER UPDATE OF balance ON virtual_cards
        FOR EACH ROW EXECUTE FUNCTION audit_terminal_balance_write();
    `);
    await handleSwervWebhook(makeReq(transactionEvent({ amount: 400, status: "DECLINED" })), makeRes().res);
    await handleSwervWebhook(
      makeReq(transactionEvent({ amount: 400, status: "FAILED", reference: "ref_two" })),
      makeRes().res,
    );
    await processSwervEvent(
      "card.transaction",
      transactionEvent({
        amount: 500,
        category: "FUNDING",
        type: "CREDIT",
        status: "FAILED",
        transaction_id: "txn_failed_funding",
        reference: "ref_failed_funding",
      }),
    );
    const reversed = await processSwervEvent(
      "card.transaction",
      transactionEvent({
        amount: 500,
        category: "FUNDING",
        type: "CREDIT",
        status: "REVERSE",
        card_balance: 800,
        transaction_id: "txn_reversed_funding",
        reference: "ref_reversed_funding",
      }),
    );
    await processSwervEvent(
      "card.transaction",
      transactionEvent({
        amount: 500,
        category: "FUNDING",
        type: "CREDIT",
        status: "COMPLETED",
        card_balance: 1500,
        transaction_id: "txn_reversed_funding",
        reference: "ref_reversed_funding",
      }),
    );
    const [card] = await rows(`SELECT * FROM virtual_cards WHERE card_id = '${CARD_ID}'`);
    expect(Number(card.balance)).toBe(10);
    const fundingRows = await rows(
      `SELECT status, funding_settled_at, funding_balance_applied_at, funding_balance_reversed_at
         FROM card_transactions
        WHERE provider_transaction_id IN ('txn_failed_funding', 'txn_reversed_funding')
        ORDER BY provider_transaction_id`,
    );
    expect(fundingRows.map((row) => row.status)).toEqual(["FAILED", "REVERSED"]);
    expect(fundingRows.every((row) => row.funding_settled_at == null)).toBe(true);
    expect(fundingRows.every((row) => row.funding_balance_applied_at == null)).toBe(true);
    expect(fundingRows.every((row) => row.funding_balance_reversed_at == null)).toBe(true);
    expect(await rows("SELECT id FROM terminal_balance_write_audit")).toHaveLength(0);
    expect(reversed.note).toContain("successful top-up not applied");
  });

  it("never drives the balance negative", async () => {
    await handleSwervWebhook(makeReq(transactionEvent({ amount: 50000, status: "APPROVED" })), makeRes().res);
    const [card] = await rows(`SELECT * FROM virtual_cards WHERE card_id = '${CARD_ID}'`);
    expect(Number(card.balance)).toBe(0);
  });

  it("applies concurrent spends without losing either", async () => {
    await Promise.all([
      handleSwervWebhook(makeReq(transactionEvent({ amount: 300, reference: "ref_a" })), makeRes().res),
      handleSwervWebhook(makeReq(transactionEvent({ amount: 200, reference: "ref_b" })), makeRes().res),
    ]);
    const [card] = await rows(`SELECT * FROM virtual_cards WHERE card_id = '${CARD_ID}'`);
    expect(Number(card.balance)).toBe(5);
  });
});

describe("infrastructure failures ask Swerv to retry", () => {
  it("answers 503 when the event cannot even be recorded", async () => {
    await client.exec(`ALTER TABLE card_webhook_events DROP COLUMN raw_payload;`);

    const { res, captured } = makeRes();
    await handleSwervWebhook(makeReq(transactionEvent()), res);

    expect(captured.status).toBe(503);
    expect(await rows("SELECT * FROM card_transactions")).toHaveLength(0);
  });

  it("releases the claim and answers 503 when the rollout gate pauses a legacy webhook", async () => {
    await client.exec(`
      CREATE FUNCTION test_pause_legacy_funding() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION USING ERRCODE = '57P03', MESSAGE = 'typed identity rollout in progress';
      END;
      $$;
      CREATE TRIGGER test_pause_legacy_funding
        BEFORE INSERT ON card_transactions
        FOR EACH ROW EXECUTE FUNCTION test_pause_legacy_funding();
    `);

    const event = transactionEvent({ category: "FUNDING", type: "CREDIT", status: "COMPLETED" });
    const { res, captured } = makeRes();
    await handleSwervWebhook(makeReq(event), res);

    expect(captured.status).toBe(503);
    expect(await rows("SELECT * FROM card_webhook_events")).toHaveLength(0);
  });

  it("lets a retry succeed after the transient cause is fixed", async () => {
    await client.exec(`ALTER TABLE card_transactions RENAME TO card_transactions_hidden;`);
    await handleSwervWebhook(makeReq(transactionEvent()), makeRes().res);
    expect(await rows("SELECT * FROM card_webhook_events")).toHaveLength(0);

    await client.exec(`ALTER TABLE card_transactions_hidden RENAME TO card_transactions;`);
    const retry = makeRes();
    await handleSwervWebhook(makeReq(transactionEvent()), retry.res);

    expect(retry.captured.status).toBe(200);
    expect(retry.captured.body).toMatchObject({ result: "processed" });
    expect(await rows("SELECT * FROM card_transactions")).toHaveLength(1);
  });

  it("still retires a bad payload permanently rather than inviting a retry storm", async () => {
    const bad = {
      event: "card.transaction",
      data: { card_id: CARD_ID, reference: "ref_bad", amount: "not-a-number", status: "APPROVED" },
    };
    const first = makeRes();
    await handleSwervWebhook(makeReq(bad), first.res);
    expect(first.captured.status).toBe(200);
    expect(first.captured.body).toMatchObject({ result: "failed" });

    const [row] = await rows("SELECT * FROM card_webhook_events");
    expect(row.process_status).toBe("failed");

    const second = makeRes();
    await handleSwervWebhook(makeReq(bad), second.res);
    expect(second.captured.body).toMatchObject({ duplicate: true });
  });
});

describe("card.created backfills the details async issuance could not supply", () => {
  const PENDING_CARD = "card_pending_1";

  beforeEach(async () => {
    await client.exec(`
      INSERT INTO virtual_cards
        (user_id, card_id, currency, status, provider, balance, masked_number, expiry_month, expiry_year)
      VALUES
        ('${USER_ID}', '${PENDING_CARD}', 'USD', 'pending', 'swerv', '0.00',
         '•••• •••• •••• ••••', NULL, NULL);
    `);
  });

  it("fills in the mask, expiry and encrypted PAN", async () => {
    getCardResult = {
      status: "active",
      maskedNumber: "•••• •••• •••• 5678",
      expiryMonth: "12",
      expiryYear: "2030",
      fullCardNumber: "5412750112345678",
      cvv: "123",
    };

    await handleSwervWebhook(
      makeReq({ event: "card.created", data: { id: PENDING_CARD, updated_at: "t" } }),
      makeRes().res,
    );

    const [card] = await rows(`SELECT * FROM virtual_cards WHERE card_id = '${PENDING_CARD}'`);
    expect(card.masked_number).toBe("•••• •••• •••• 5678");
    expect(card.expiry_month).toBe("12");
    expect(card.expiry_year).toBe("2030");
    expect(card.full_card_number_encrypted).toBeTruthy();
  });

  it("never stores the PAN in cleartext and never stores the CVV", async () => {
    getCardResult = {
      status: "active",
      maskedNumber: "•••• •••• •••• 5678",
      expiryMonth: "12",
      expiryYear: "2030",
      fullCardNumber: "5412750112345678",
      cvv: "123",
    };

    await handleSwervWebhook(
      makeReq({ event: "card.created", data: { id: PENDING_CARD, updated_at: "t" } }),
      makeRes().res,
    );

    const dump = JSON.stringify(await rows(`SELECT * FROM virtual_cards WHERE card_id = '${PENDING_CARD}'`));
    expect(dump).not.toContain("5412750112345678");
    expect(dump).not.toContain('"123"');
  });

  it("leaves existing details alone rather than overwriting good data", async () => {
    await client.exec(`
      UPDATE virtual_cards
      SET masked_number = '•••• •••• •••• 1111', expiry_month = '01', expiry_year = '2029',
          full_card_number_encrypted = 'already-encrypted'
      WHERE card_id = '${PENDING_CARD}';
    `);
    getCardResult = {
      status: "active",
      maskedNumber: "•••• •••• •••• 9999",
      expiryMonth: "12",
      expiryYear: "2030",
      fullCardNumber: "5412750112345678",
    };

    await handleSwervWebhook(
      makeReq({ event: "card.created", data: { id: PENDING_CARD, updated_at: "t" } }),
      makeRes().res,
    );

    const [card] = await rows(`SELECT * FROM virtual_cards WHERE card_id = '${PENDING_CARD}'`);
    expect(card.masked_number).toBe("•••• •••• •••• 1111");
    expect(card.expiry_month).toBe("01");
    expect(card.full_card_number_encrypted).toBe("already-encrypted");
  });

  it("writes no placeholder when the issuer still has nothing to say", async () => {
    getCardResult = null;

    await handleSwervWebhook(
      makeReq({ event: "card.created", data: { id: PENDING_CARD, updated_at: "t" } }),
      makeRes().res,
    );

    const [card] = await rows(`SELECT * FROM virtual_cards WHERE card_id = '${PENDING_CARD}'`);
    expect(card.masked_number).toBe("•••• •••• •••• ••••");
    expect(card.full_card_number_encrypted).toBeNull();
    const [row] = await rows("SELECT * FROM card_webhook_events");
    expect(row.process_status).toBe("processed");
  });

  it("does not attempt a backfill on freeze/unfreeze/terminate", async () => {
    getCardCalls.length = 0;
    await handleSwervWebhook(
      makeReq({ event: "card.freezed", data: { id: PENDING_CARD, updated_at: "t" } }),
      makeRes().res,
    );
    expect(getCardCalls).toHaveLength(0);
  });
});

describe("a WITHDRAW settlement credits the customer", () => {
  const FX_BASE = 1650;
  const FX_MARKUP = 0.015;
  const NET_NGN = 4875.75;

  const withdrawEvent = (over: Record<string, unknown> = {}) =>
    transactionEvent({
      category: "WITHDRAW",
      status: "COMPLETED",
      type: "DEBIT",
      transaction_id: "swerv_txn_w1",
      reference: "swerv_ref_w1",
      amount: 300,
      ...over,
    });

  async function pendWithdrawal(amount = 3, netNgn = NET_NGN): Promise<number> {
    await client.exec(`
      UPDATE virtual_cards SET balance = balance - ${amount} WHERE card_id = '${CARD_ID}';
      INSERT INTO card_transactions (card_id, user_id, amount, currency, type, status, description)
        VALUES ('${CARD_ID}', '${USER_ID}', '${amount}', 'USD', 'DEBIT', 'PENDING', 'Withdraw to wallet');
      INSERT INTO card_withdrawals
        (card_id, user_id, provider, amount, currency, status, fx_base_rate, fx_markup_rate,
         gross_ngn, fee_ngn, net_ngn, card_transaction_id)
        VALUES ('${CARD_ID}', '${USER_ID}', 'swerv', '${amount}', 'USD', 'PENDING',
                '${FX_BASE}', '${FX_MARKUP}', '${(amount * FX_BASE).toFixed(2)}',
                '${(amount * FX_BASE * FX_MARKUP).toFixed(2)}', '${netNgn}',
                (SELECT id FROM card_transactions ORDER BY id DESC LIMIT 1));
    `);
    const [row] = await rows(`SELECT id FROM card_withdrawals ORDER BY id DESC LIMIT 1`);
    return Number(row.id);
  }

  async function walletBalance(): Promise<number> {
    const [w] = await rows(`SELECT balance FROM wallets WHERE user_id = '${USER_ID}'`);
    return parseFloat(String(w.balance));
  }

  it("credits the naira wallet and confirms the withdrawal", async () => {
    const id = await pendWithdrawal();
    const { res, captured } = makeRes();

    await handleSwervWebhook(makeReq(withdrawEvent()), res);

    expect(captured.status).toBe(200);
    expect(await walletBalance()).toBe(NET_NGN);

    const [row] = await rows(`SELECT * FROM card_withdrawals WHERE id = ${id}`);
    expect(row.status).toBe("CONFIRMED");
    expect(row.confirmed_at).not.toBeNull();
    expect(row.wallet_transaction_id).not.toBeNull();
  });

  it("settles the PENDING card ledger row instead of adding a second one", async () => {
    await pendWithdrawal();
    await handleSwervWebhook(makeReq(withdrawEvent()), makeRes().res);

    const txns = await rows(`SELECT * FROM card_transactions ORDER BY id`);
    expect(txns).toHaveLength(1);
    expect(txns[0].status).toBe("SUCCESS");
  });

  it("does not debit the card balance again — the hold already did", async () => {
    await pendWithdrawal(3);
    await handleSwervWebhook(makeReq(withdrawEvent()), makeRes().res);
    const [card] = await rows(`SELECT * FROM virtual_cards WHERE card_id = '${CARD_ID}'`);
    expect(Number(card.balance)).toBe(7);
  });

  it("credits once when Swerv redelivers the settlement", async () => {
    await pendWithdrawal();
    await handleSwervWebhook(makeReq(withdrawEvent()), makeRes().res);
    await handleSwervWebhook(makeReq(withdrawEvent()), makeRes().res);
    expect(await walletBalance()).toBe(NET_NGN);
    expect(await rows(`SELECT * FROM transactions WHERE type = 'card_withdrawal'`)).toHaveLength(1);
  });

  it("credits once when the redelivery carries a refreshed updated_at", async () => {
    await pendWithdrawal();
    await handleSwervWebhook(makeReq(withdrawEvent()), makeRes().res);
    await handleSwervWebhook(
      makeReq(withdrawEvent({ updated_at: "2026-09-01T09:00:00Z" })),
      makeRes().res,
    );
    expect(await walletBalance()).toBe(NET_NGN);
  });

  it("credits nothing for a WITHDRAW that is still PENDING at Swerv", async () => {
    await pendWithdrawal();
    await handleSwervWebhook(makeReq(withdrawEvent({ status: "PENDING" })), makeRes().res);
    expect(await walletBalance()).toBe(0);
    const [row] = await rows(`SELECT * FROM card_withdrawals`);
    expect(row.status).toBe("PENDING");
  });

  it("credits nothing when the type is not DEBIT", async () => {
    await pendWithdrawal();
    await handleSwervWebhook(makeReq(withdrawEvent({ type: "CREDIT" })), makeRes().res);
    expect(await walletBalance()).toBe(0);
    const [row] = await rows(`SELECT * FROM card_withdrawals`);
    expect(row.status).toBe("PENDING");
  });

  it("releases the hold and credits nothing when Swerv refuses the withdrawal", async () => {
    await pendWithdrawal(3);
    await handleSwervWebhook(makeReq(withdrawEvent({ status: "FAILED" })), makeRes().res);

    expect(await walletBalance()).toBe(0);
    const [card] = await rows(`SELECT * FROM virtual_cards WHERE card_id = '${CARD_ID}'`);
    expect(Number(card.balance)).toBe(10);
    const [row] = await rows(`SELECT * FROM card_withdrawals`);
    expect(row.status).toBe("FAILED");
  });

  it("does not charge the customer a decline fee for a refused withdrawal", async () => {
    await pendWithdrawal(3);
    await handleSwervWebhook(makeReq(withdrawEvent({ status: "DECLINED" })), makeRes().res);
    expect(await rows("SELECT * FROM card_failures")).toHaveLength(0);
    expect(await rows(`SELECT * FROM transactions WHERE type = 'card_failed_txn_fee'`)).toHaveLength(0);
  });

  it("confirms a settlement reported net of Swerv's own withdrawal fee", async () => {
    const id = await pendWithdrawal(3);
    await handleSwervWebhook(makeReq(withdrawEvent({ amount: 250 })), makeRes().res);

    const [row] = await rows(`SELECT * FROM card_withdrawals WHERE id = ${id}`);
    expect(row.status).toBe("CONFIRMED");
    expect(await walletBalance()).toBe(NET_NGN);
    expect(parseFloat(String(row.provider_settled_amount))).toBe(2.5);
  });

  it("refuses to confirm when more came back than went out", async () => {
    const id = await pendWithdrawal(3);
    await handleSwervWebhook(makeReq(withdrawEvent({ amount: 5000 })), makeRes().res);

    const [row] = await rows(`SELECT * FROM card_withdrawals WHERE id = ${id}`);
    expect(row.status).toBe("PENDING");
    expect(await walletBalance()).toBe(0);
  });

  it("records the provider reference for reconciliation", async () => {
    const id = await pendWithdrawal();
    await handleSwervWebhook(makeReq(withdrawEvent()), makeRes().res);
    const [row] = await rows(`SELECT * FROM card_withdrawals WHERE id = ${id}`);
    expect(row.provider_ref).toBe("swerv_ref_w1");
  });

  it("treats a WITHDRAW with nothing pending as ordinary card history", async () => {
    await handleSwervWebhook(makeReq(withdrawEvent()), makeRes().res);
    const txns = await rows(`SELECT * FROM card_transactions`);
    expect(txns).toHaveLength(1);
    expect(await walletBalance()).toBe(0);
  });
});

describe("a declined spend is recorded, and the delivery succeeds", () => {
  it("answers 200 and writes a failure row keyed on transaction_id", async () => {
    const { res, captured } = makeRes();
    await handleSwervWebhook(
      makeReq(
        transactionEvent({
          status: "DECLINED",
          reason: "Insufficient funds",
          transaction_id: "swerv_txn_d1",
          reference: "swerv_ref_d1",
          charges: 50,
        }),
      ),
      res,
    );

    expect(captured.status).toBe(200);
    const [failure] = await rows("SELECT * FROM card_failures");
    expect(failure.provider_event_key).toBe("swerv_txn_d1");
    expect(failure.provider_reference).toBe("swerv_ref_d1");
    expect(failure.category).toBe("INSUFFICIENT_FUNDS");
    expect(failure.billability).toBe("BILLABLE");
    expect(parseFloat(String(failure.provider_charge_amount))).toBe(0.5);
  });

  it("does NOT bill the customer for a decline whose reason we cannot classify", async () => {
    await handleSwervWebhook(
      makeReq(
        transactionEvent({
          status: "DECLINED",
          transaction_id: "swerv_txn_d3",
          charges: 50,
        }),
      ),
      makeRes().res,
    );

    const [failure] = await rows("SELECT * FROM card_failures");
    expect(failure.category).toBe("OTHER");
    expect(failure.billability).toBe("NOT_BILLABLE");
    expect(failure.customer_fee_usd).toBeNull();
    expect(await rows(`SELECT * FROM transactions WHERE type = 'card_failed_txn_fee'`)).toHaveLength(0);
  });

  it("records one failure when the decline is redelivered", async () => {
    const event = transactionEvent({
      status: "DECLINED",
      transaction_id: "swerv_txn_d2",
      reference: "swerv_ref_d2",
    });
    await handleSwervWebhook(makeReq(event), makeRes().res);
    await handleSwervWebhook(makeReq(event), makeRes().res);
    expect(await rows("SELECT * FROM card_failures")).toHaveLength(1);
  });
});

describe("the card balance follows the issuer, not our arithmetic", () => {
  const previousUnit = process.env.SWERV_AMOUNT_UNIT;
  beforeEach(() => {
    process.env.SWERV_AMOUNT_UNIT = "major";
  });
  afterEach(() => {
    if (previousUnit === undefined) delete process.env.SWERV_AMOUNT_UNIT;
    else process.env.SWERV_AMOUNT_UNIT = previousUnit;
  });

  const cardUpdated = (balance: number) => ({
    event: "card.updated",
    data: {
      id: CARD_ID,
      status: "ACTIVE",
      balance,
      currency: "USD",
      created_at: "2026-09-07T17:19:34Z",
      updated_at: "2026-09-09T18:00:04Z",
    },
  });

  const funding = (over: Record<string, unknown>) =>
    transactionEvent({
      type: "CREDIT",
      category: "FUNDING",
      status: "COMPLETED",
      amount: 1.41,
      charges: 0.5,
      currency: "USD",
      ...over,
    });

  const balanceNow = async () => {
    const [card] = await rows(`SELECT balance FROM virtual_cards WHERE card_id = '${CARD_ID}'`);
    return Number(card.balance);
  };

  it("does not add a funding the issuer has already included", async () => {
    await handleSwervWebhook(makeReq(cardUpdated(3.9299999999999997)), makeRes().res);
    await handleSwervWebhook(
      makeReq(funding({ transaction_id: "txn_1", reference: "ref_v4x3rpa9dEYzxSB5thqU", card_balance: 3.9299999999999997 })),
      makeRes().res,
    );

    expect(await balanceNow()).toBeCloseTo(3.93, 2);
  });

  it("reaches the same balance whichever of the two lands first", async () => {
    await handleSwervWebhook(
      makeReq(funding({ transaction_id: "txn_2", reference: "ref_order_a", card_balance: 3.93 })),
      makeRes().res,
    );
    await handleSwervWebhook(makeReq(cardUpdated(3.93)), makeRes().res);

    expect(await balanceNow()).toBeCloseTo(3.93, 2);
  });

  it("replays the whole reported incident and lands where the issuer did", async () => {
    await handleSwervWebhook(makeReq(cardUpdated(3.9299999999999997)), makeRes().res);
    await handleSwervWebhook(
      makeReq(funding({ transaction_id: "txn_f1", reference: "ref_f1", card_balance: 3.9299999999999997 })),
      makeRes().res,
    );
    expect(await balanceNow(), "after the first funding").toBeCloseTo(3.93, 2);

    await handleSwervWebhook(
      makeReq(funding({ transaction_id: "txn_f2", reference: "ref_f2", card_balance: 5.34 })),
      makeRes().res,
    );
    await handleSwervWebhook(makeReq(cardUpdated(5.34)), makeRes().res);
    expect(await balanceNow(), "after the second funding — this read 6.75").toBeCloseTo(5.34, 2);

    await handleSwervWebhook(
      makeReq(
        transactionEvent({
          transaction_id: "txn_w1",
          reference: "ref_Vig1X27xmSxj1uMg1BUQ",
          type: "DEBIT",
          category: "WITHDRAW",
          status: "COMPLETED",
          amount: 0.995,
          charges: 0.005,
          card_balance: 4.34,
        }),
      ),
      makeRes().res,
    );
    await handleSwervWebhook(makeReq(cardUpdated(4.34)), makeRes().res);

    expect(await balanceNow(), "after the withdrawal").toBeCloseTo(4.34, 2);
  });

  it("is idempotent, where adding an amount never could be", async () => {
    const event = funding({ transaction_id: "txn_3", reference: "ref_replay", card_balance: 3.93 });
    await handleSwervWebhook(makeReq(event), makeRes().res);
    await handleSwervWebhook(makeReq(event), makeRes().res);

    expect(await balanceNow()).toBeCloseTo(3.93, 2);
  });

  it("still records the movement on the card's own ledger", async () => {
    await handleSwervWebhook(
      makeReq(funding({ transaction_id: "txn_4", reference: "ref_ledger", card_balance: 3.93 })),
      makeRes().res,
    );

    const [txn] = await rows("SELECT * FROM card_transactions WHERE provider_ref = 'ref_ledger'");
    expect(txn, "the card ledger row was not written").toBeDefined();
    expect(txn.type).toBe("CREDIT");
    expect(Number(txn.amount)).toBeCloseTo(1.41, 2);
  });

  it("falls back to the relative form when the issuer sends no balance", async () => {
    await handleSwervWebhook(makeReq(cardUpdated(3.93)), makeRes().res);
    await handleSwervWebhook(
      makeReq(
        transactionEvent({
          transaction_id: "txn_5",
          reference: "ref_no_balance",
          type: "DEBIT",
          category: "Transaction",
          status: "COMPLETED",
          amount: 0.93,
          charges: 0,
        }),
      ),
      makeRes().res,
    );

    expect(await balanceNow()).toBeCloseTo(3.0, 2);
  });

  it("never lets the fallback drive a balance negative", async () => {
    await handleSwervWebhook(makeReq(cardUpdated(0.5)), makeRes().res);
    await handleSwervWebhook(
      makeReq(
        transactionEvent({
          transaction_id: "txn_6",
          reference: "ref_overdraw",
          type: "DEBIT",
          category: "Transaction",
          status: "COMPLETED",
          amount: 5,
          charges: 0,
        }),
      ),
      makeRes().res,
    );

    expect(await balanceNow()).toBe(0);
  });

  it("adopts the issuer's balance even from a declined transaction", async () => {
    await handleSwervWebhook(makeReq(cardUpdated(9.99)), makeRes().res);
    await handleSwervWebhook(
      makeReq(
        transactionEvent({
          transaction_id: "txn_7",
          reference: "ref_declined",
          type: "DEBIT",
          status: "DECLINED",
          amount: 2,
          charges: 0,
          card_balance: 7.5,
          created_at: "2026-09-09T19:00:00Z",
          updated_at: "2026-09-09T19:00:00Z",
        }),
      ),
      makeRes().res,
    );

    expect(await balanceNow()).toBeCloseTo(7.5, 2);
  });
});

describe("out-of-order, duplicate and stale balance events", () => {
  const EARLY = "2026-09-09T18:00:00Z";
  const LATE = "2026-09-09T18:05:00Z";

  const updated = (balance: number, at: string) => ({
    event: "card.updated",
    data: { id: CARD_ID, balance, status: "ACTIVE", updated_at: at },
  });

  const funding = (cardBalance: number, at: string, over: Record<string, unknown> = {}) =>
    transactionEvent({
      id: `txn_${at}`,
      transaction_id: `txn_${at}`,
      reference: `ref_${at}`,
      amount: 100,
      type: "CREDIT",
      category: "FUNDING",
      status: "COMPLETED",
      card_balance: cardBalance,
      created_at: at,
      updated_at: at,
      ...over,
    });

  const deliver = async (body: unknown) => {
    await handleSwervWebhook(makeReq(body), makeRes().res);
  };
  const balance = async (): Promise<number> => {
    const [card] = await rows(`SELECT balance FROM virtual_cards WHERE card_id = '${CARD_ID}'`);
    return Number(card.balance);
  };
  const syncedAt = async (): Promise<string | null> => {
    const [card] = await rows(`SELECT balance_synced_at FROM virtual_cards WHERE card_id = '${CARD_ID}'`);
    return card.balance_synced_at ? new Date(card.balance_synced_at as string).toISOString() : null;
  };

  it("1. card.updated then card.transaction — the later figure stands", async () => {
    await deliver(updated(5000, EARLY));
    expect(await balance()).toBe(50);
    await deliver(funding(6000, LATE));
    expect(await balance()).toBe(60);
  });

  it("2. card.transaction then card.updated — the later figure stands", async () => {
    await deliver(funding(6000, EARLY));
    expect(await balance()).toBe(60);
    await deliver(updated(7000, LATE));
    expect(await balance()).toBe(70);
  });

  it("3. the same card.updated twice is harmless — one effect, second answered duplicate", async () => {
    await deliver(updated(5000, EARLY));
    const { res, captured } = makeRes();
    await handleSwervWebhook(makeReq(updated(5000, EARLY)), res);

    expect(captured.status).toBe(200);
    expect((captured.body as any).duplicate).toBe(true);
    expect(await balance()).toBe(50);
    expect(await rows(`SELECT * FROM card_webhook_events WHERE event_type = 'card.updated'`)).toHaveLength(1);
  });

  it("4. the same card.transaction twice writes ONE ledger row and credits once", async () => {
    await deliver(funding(6000, EARLY));
    await deliver(funding(6000, EARLY));

    expect(await rows("SELECT * FROM card_transactions")).toHaveLength(1);
    expect(await balance()).toBe(60);
  });

  it("5. a stale card.updated does NOT roll the balance backwards", async () => {
    await deliver(updated(7000, LATE));
    expect(await balance()).toBe(70);

    await deliver(updated(5000, EARLY));
    expect(await balance()).toBe(70);
    expect(await syncedAt()).toBe(new Date(LATE).toISOString());
  });

  it("6. a stale card.transaction does NOT roll the balance backwards", async () => {
    await deliver(updated(7000, LATE));
    expect(await balance()).toBe(70);

    await deliver(funding(5000, EARLY));
    expect(await balance()).toBe(70);
  });

  it("7. freeze then a stale card.updated leaves the monetary balance alone", async () => {
    await deliver(updated(7000, LATE));
    await deliver({ event: "card.freezed", data: { id: CARD_ID, card_id: CARD_ID } });

    expect(await balance()).toBe(70);

    await deliver(updated(5000, EARLY));
    expect(await balance()).toBe(70);
  });

  it("8. unfreeze then a stale card.updated leaves the monetary balance alone", async () => {
    await deliver(updated(7000, LATE));
    await deliver({ event: "card.unfreezed", data: { id: CARD_ID, card_id: CARD_ID } });
    expect(await balance()).toBe(70);

    await deliver(updated(5000, EARLY));
    expect(await balance()).toBe(70);
  });

  it("an equal-timestamped event is still applied, because one movement fires both events", async () => {
    await deliver(updated(6000, EARLY));
    await deliver(funding(6000, EARLY));

    expect(await balance()).toBe(60);
    expect(await rows("SELECT * FROM card_transactions")).toHaveLength(1);
  });
});

describe("a provider event for a card that is not persisted YET", () => {
  const OTHER = "card_not_yet_inserted";

  it("is DEFERRED, not ignored — the status distinguishes 'not ours' from 'not yet'", async () => {
    await handleSwervWebhook(
      makeReq(transactionEvent({ id: "txn_race", card_id: OTHER, reference: "ref_race" })),
      makeRes().res,
    );

    const [event] = await rows(
      `SELECT * FROM card_webhook_events WHERE card_id = '${OTHER}'`,
    );
    expect(event.process_status).toBe("deferred");
    expect(String(event.process_error)).toContain("not in virtual_cards YET");
  });

  it("schedules a retry and leaves processed_at NULL, so it cannot read as finished", async () => {
    await handleSwervWebhook(
      makeReq(transactionEvent({ id: "txn_race2", card_id: OTHER, reference: "ref_race2" })),
      makeRes().res,
    );
    const [event] = await rows(`SELECT * FROM card_webhook_events WHERE card_id = '${OTHER}'`);
    expect(event.next_attempt_at).not.toBeNull();
    expect(event.processed_at).toBeNull();
    expect(Number(event.deferred_attempts)).toBe(0);
  });

  it("writes no ledger row while deferred, because the card is unknown", async () => {
    await handleSwervWebhook(
      makeReq(transactionEvent({ id: "txn_race3", card_id: OTHER, reference: "ref_race3" })),
      makeRes().res,
    );
    expect(await rows(`SELECT * FROM card_transactions WHERE card_id = '${OTHER}'`)).toHaveLength(0);
  });

  it("defers card.updated too, since it carries the authoritative balance", async () => {
    await handleSwervWebhook(
      makeReq({ event: "card.updated", data: { id: OTHER, balance: 500, updated_at: "2026-09-09T18:00:00Z" } }),
      makeRes().res,
    );
    const [event] = await rows(
      `SELECT * FROM card_webhook_events WHERE card_id = '${OTHER}' AND event_type = 'card.updated'`,
    );
    expect(event.process_status).toBe("deferred");
  });

  it("processes normally once the card exists — the same payload, replayed, credits the ledger", async () => {
    await client.exec(
      `INSERT INTO virtual_cards (user_id, card_id, currency, balance, status, provider)
       VALUES ('${USER_ID}', '${OTHER}', 'USD', '0.00', 'active', 'swerv')`,
    );
    await handleSwervWebhook(
      makeReq(
        transactionEvent({
          id: "txn_after",
          card_id: OTHER,
          reference: "ref_after",
          amount: 100,
          type: "CREDIT",
          category: "FUNDING",
          status: "COMPLETED",
          card_balance: 100,
        }),
      ),
      makeRes().res,
    );

    const ledger = await rows(`SELECT * FROM card_transactions WHERE card_id = '${OTHER}'`);
    expect(ledger).toHaveLength(1);
    expect(ledger[0].type).toBe("CREDIT");
    expect(ledger[0].provider_ref).toBe("ref_after");
  });
});

describe("a funding replayed through the dispatcher", () => {
  const funding = () =>
    transactionEvent({
      id: "txn_creation_min",
      transaction_id: "txn_creation_min",
      reference: "ref_creation_min",
      amount: 100,
      type: "CREDIT",
      category: "FUNDING",
      status: "COMPLETED",
      card_balance: 100,
      created_at: "2026-09-09T10:00:00Z",
      updated_at: "2026-09-09T10:00:00Z",
    });

  it("writes ONE ledger row however many times it is dispatched", async () => {
    await processSwervEvent("card.transaction", funding());
    await processSwervEvent("card.transaction", funding());
    await processSwervEvent("card.transaction", funding());

    const ledger = await rows(`SELECT * FROM card_transactions WHERE card_id = '${CARD_ID}'`);
    expect(ledger).toHaveLength(1);
  });

  it("reports the repeat as already applied rather than silently ignoring it", async () => {
    await processSwervEvent("card.transaction", funding());
    const second = await processSwervEvent("card.transaction", funding());
    expect(second.status).toBe("processed");
    expect(second.note).toContain("already applied");
  });

  it("matches a legacy row written by the ROUTE, which proves provider_ref is the transaction id", async () => {
    await client.exec(
      `INSERT INTO card_transactions (
         card_id, user_id, amount, currency, type, status, provider_ref,
         source_amount_ngn, fx_rate, fx_base_rate, fx_markup_rate, fx_spread_ngn
       ) VALUES (
         '${CARD_ID}', '${USER_ID}', '1.00', 'USD', 'CREDIT', 'SUCCESS',
         'txn_creation_min', '1600.00', '1600.0000', '1580.0000', '0.012658', '20.00'
       )`,
    );
    const outcome = await processSwervEvent("card.transaction", funding());

    expect(outcome.note).toContain("already applied");
    const ledger = await rows(`SELECT * FROM card_transactions WHERE card_id = '${CARD_ID}'`);
    expect(ledger).toHaveLength(1);
    expect(ledger[0].provider_transaction_id).toBe("txn_creation_min");
  });

  it("keeps an unverifiable legacy DELIVERY reference visible instead of guessing identity", async () => {
    await client.exec(
      `INSERT INTO card_transactions (card_id, user_id, amount, currency, type, status, provider_ref)
       VALUES ('${CARD_ID}', '${USER_ID}', '1.00', 'USD', 'CREDIT', 'SUCCESS', 'ref_creation_min')`,
    );
    const outcome = await processSwervEvent("card.transaction", funding());

    expect(outcome.note).toContain("CREDIT/SUCCESS");
    expect(await rows(`SELECT * FROM card_transactions WHERE card_id = '${CARD_ID}'`)).toHaveLength(2);
  });

  it("still records a genuinely different funding", async () => {
    await processSwervEvent("card.transaction", funding());
    await processSwervEvent(
      "card.transaction",
      transactionEvent({
        id: "txn_other",
        transaction_id: "txn_other",
        reference: "ref_other",
        amount: 500,
        type: "CREDIT",
        category: "FUNDING",
        status: "COMPLETED",
        card_balance: 600,
        created_at: "2026-09-09T11:00:00Z",
        updated_at: "2026-09-09T11:00:00Z",
      }),
    );
    expect(await rows(`SELECT * FROM card_transactions WHERE card_id = '${CARD_ID}'`)).toHaveLength(2);
  });
});
