/**
 * Swerv webhook handling: authentication, idempotency, and ledger discipline.
 *
 * ## Why this runs against a real database
 *
 * The duplicate protection IS the `card_webhook_events.event_key` UNIQUE index.
 * Asserting it with an in-memory set would test the test, not the mechanism —
 * and the failure mode being guarded against is specifically a race between two
 * concurrent deliveries, which only a real constraint can settle. PGlite is real
 * Postgres, so the `ON CONFLICT DO NOTHING` claim is adjudicated by an actual
 * planner.
 *
 * ## What must be true
 *
 *  - an unauthenticated delivery is rejected and processed by nothing;
 *  - a replayed delivery has no second effect on any table;
 *  - two concurrent identical deliveries produce exactly one effect;
 *  - an APPROVED and a later REVERSE for the same reference BOTH land, because
 *    suppressing a reversal loses money silently;
 *  - no customer wallet is touched anywhere in this file's code paths, because the
 *    ledger rules for Swerv cards are not defined yet;
 *  - the contactless activation code is never persisted.
 */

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

/** Reconciliation is exercised in cards/__tests__/lifecycle.test.ts. */
const reconcileCalls: string[] = [];
vi.mock("../../cards/lifecycle", () => ({
  async reconcileCard(cardId: string) {
    reconcileCalls.push(cardId);
    return { cardId, result: "settled", localStatus: "frozen" };
  },
}));

/**
 * The issuer read used by the `card.created` backfill.
 *
 * `getCardResult` is what the issuer reports; setting it to null reproduces
 * "the issuer had nothing to say", which `card_provider_adapter.getCard` signals by
 * swallowing its error and returning null.
 */
let getCardResult: Record<string, unknown> | null = null;
const getCardCalls: string[] = [];
vi.mock("../../card_provider_adapter", () => ({
  async getCard(cardId: string) {
    getCardCalls.push(cardId);
    return getCardResult;
  },
  CARDS_ARE_FABRICATED: false,
}));

/** Real encryption is exercised in kyc's own tests; this proves only that it ran. */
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

// ── Fixtures ─────────────────────────────────────────────────────────────────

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

/** Minimal Express doubles. */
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
    // Wire values are minor units (Swerv-confirmed): 1250 = $12.50.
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

// ── Authentication ───────────────────────────────────────────────────────────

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
    /*
     * Swerv confirmed on 2026-08-31 that standard financial webhooks are NOT HMAC-signed and
     * are authenticated by the static `X-SWERV-SECRET` header over HTTPS.
     *
     * Asserted explicitly because the codebase also contains a real HMAC verifier, for
     * contactless activation. Someone generalising that to "all Swerv webhooks are signed"
     * would reject every genuine financial delivery — and the symptom would look like a Swerv
     * outage rather than a change we made. This test is what makes that a failing build.
     */
    const { res, captured } = makeRes();
    await handleSwervWebhook(makeReq(transactionEvent()), res);

    expect(captured.status).toBe(200);
    // And it really did process, rather than being accepted and dropped.
    expect(await rows("SELECT * FROM card_webhook_events")).toHaveLength(1);
  });

  it("reads the secret from X-SWERV-SECRET specifically", async () => {
    /*
     * The header NAME is part of the contract Swerv stated. A delivery carrying the right
     * secret under a different header name must fail — otherwise the endpoint would accept a
     * value from a header an attacker or a proxy could more plausibly control, and we would
     * not notice if Swerv renamed theirs.
     */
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
    /*
     * Swerv document the header as `X-SWERV-SECRET`; Node's `req.headers` keys are lowercased.
     * A verifier that looked for the documented casing verbatim would reject everything, so
     * the lookup helper is case-insensitive — and that is worth a test rather than a comment,
     * since the failure mode is total.
     */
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
    /*
     * Two different problems needing two different responses. A missing secret is our
     * configuration, is not urgent to the minute, and repeats on every provider retry — which
     * is how the alert quota got exhausted before this distinction existed. A mismatch is what
     * a probe looks like and does want a prompt alert.
     */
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

// ── Idempotency ──────────────────────────────────────────────────────────────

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
    // The ledger row must not be duplicated.
    expect(await rows("SELECT * FROM card_transactions")).toHaveLength(1);
    expect(await rows("SELECT * FROM card_webhook_events")).toHaveLength(1);
  });

  it("lets exactly one of two concurrent identical deliveries through", async () => {
    // The race the UNIQUE index exists to settle.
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
    // The most important case in this file. Keying on reference alone would drop
    // the reversal: money moves and the ledger never hears about it.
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

// ── Ledger discipline ────────────────────────────────────────────────────────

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

  /*
   * ── The merchant fields ────────────────────────────────────────────────────
   *
   * Swerv sends seven structured merchant fields. This handler used to read ONE of
   * them and flatten it into free text, so the MCC, the acquirer's merchant id, the
   * city and the country were discarded on arrival and unrecoverable afterwards.
   */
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
    // VERBATIM. This is the evidentiary record a disputed charge turns on, so it is
    // never cleaned in place — the readable version is derived at read time.
    expect(txn.merchant_name).toBe("POS-NETFLIX-US");
    expect(txn.merchant_mcc).toBe("5815");
    expect(txn.merchant_mid).toBe("MID12345");
    expect(txn.merchant_city).toBe("LOS GATOS");
    expect(txn.merchant_country).toBe("US");
    // The parsed join key, which is what collapses descriptor spellings onto a brand.
    expect(txn.merchant_key).toBe("netflix");
  });

  it("registers the merchant so its logo can be resolved later", async () => {
    await handleSwervWebhook(
      makeReq(transactionEvent({ merchant_name: "POS-NETFLIX-US", merchant_mcc: "5815" })),
      makeRes().res,
    );

    const [merchant] = await rows("SELECT * FROM card_merchants");
    expect(merchant.merchant_key).toBe("netflix");
    // The cleaned, displayable name — not the raw descriptor.
    expect(merchant.label).toBe("Netflix");
    // Kept for audit, so a wrong label can be traced to what produced it.
    expect(merchant.sample_descriptor).toBe("POS-NETFLIX-US");
    // A drawn tile is available immediately, before any logo is resolved.
    expect(merchant.mark).toBe("NE");
    expect(String(merchant.bg_color)).toMatch(/^#[0-9A-Fa-f]{6}$/);
    // Discovery must not claim to have resolved anything.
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
    // seen_count orders the resolution and review queues, so the busiest merchants
    // get a logo first.
    expect(Number(merchants[0].seen_count)).toBe(3);
  });

  it("does NOT overwrite an operator's corrected label on the next purchase", async () => {
    /*
     * The upsert bumps the counter and the timestamp and nothing else. Without that
     * restriction, a human fixing "Amzn Mktp" to "Amazon" would have their
     * correction undone by the customer's very next purchase there.
     */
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
    /*
     * "POS 1234567 LAGOS" is a channel word, a terminal number and a city. A row
     * called "Pos" or "1234567" would pollute the catalogue and then have a logo
     * looked up for it.
     */
    await handleSwervWebhook(
      makeReq(transactionEvent({ merchant_name: "POS 1234567 LAGOS" })),
      makeRes().res,
    );

    expect(await rows("SELECT * FROM card_merchants")).toHaveLength(0);
    const [txn] = await rows("SELECT * FROM card_transactions");
    // The transaction is still recorded in full, with the descriptor preserved.
    expect(txn.merchant_name).toBe("POS 1234567 LAGOS");
    expect(txn.merchant_key).toBeNull();
  });

  it("still records the transaction when the merchant catalogue is unavailable", async () => {
    /*
     * The most important guarantee here. A logo is decoration; a card transaction is
     * a record of a customer's money moving. Dropping the brand table must not be
     * able to lose one.
     */
    await client.exec(`DROP TABLE card_merchants;`);

    const { res, captured } = makeRes();
    await handleSwervWebhook(makeReq(transactionEvent({ merchant_name: "NETFLIX.COM" })), res);

    expect(captured.status).toBe(200);
    const [txn] = await rows("SELECT * FROM card_transactions");
    expect(txn.merchant_name).toBe("NETFLIX.COM");
    expect(txn.merchant_key).toBe("netflix");
  });

  it("records a provider charge as a FEE without recharging the customer", async () => {
    // Whether a Swerv fee is absorbed or passed on is a pricing decision, and
    // pricing is out of scope.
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
    /*
     * The payload below is Swerv's published sample, pasted unchanged. This is the test that was
     * missing, and its absence is why the defect it covers lived in production.
     *
     * `handleCardCharge` resolved the card with `data.card_id ?? data.id`. The real payload has no
     * top-level `card_id`, and `data.id` is the FEE transaction's id (`txn_…`) — so every live
     * delivery looked up a card by a transaction id, found nothing, and returned
     * `{ status: "ignored", note: "card txn_… is not in virtual_cards" }`. Every decline fee and
     * cross-border fee Swerv charged us went unrecorded, behind a log line that reads like a
     * legitimate skip.
     *
     * The eleven tests around this handler all passed, because every one of them invented a
     * top-level `card_id`. They asserted our assumption about the format rather than the format.
     */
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

    /*
     * Thirty cents, not three thousandths of one.
     *
     * Card amounts are minor units — Swerv confirmed it twice — so the old path divided by 100 and
     * would have written 0.0030 here. A minor unit is indivisible by definition, so a fractional
     * value is proof this field is major units. See amounts.ts.
     */
    expect(Number(txn.amount)).toBeCloseTo(0.3, 4);

    /*
     * And the raw wire value is preserved, so a wrong reading stays correctable if Swerv ever states
     * this field is minor units after all.
     */
    expect(String(txn.description)).toContain("wire 0.3");
  });

  it("acknowledges an authorisation without recording a spend", async () => {
    /*
     * `card.authorization` fires before settlement and is deliberately not acted on: the ledger moves
     * on `card.transaction`. Recording here would double-count every transaction that then settles,
     * and an authorisation that is reversed or never settles would leave a charge nobody made.
     *
     * It has its own case rather than falling through the default, so "ignored on purpose" is a
     * statement in the code instead of the side effect of an incomplete event list.
     */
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
    /*
     * `card.created.failed` is in Swerv's published event list and had no case, so it was
     * acknowledged as "no handler". A card whose creation failed then stays in whatever pending state
     * issuance left it in, indefinitely, while the customer waits for something that is never coming.
     */
    const { res, captured } = makeRes();
    await handleSwervWebhook(
      makeReq({ event: "card.created.failed", data: { id: CARD_ID, card_id: CARD_ID } }),
      res,
    );
    expect(captured.status).toBeLessThan(300);
    // Routed to the reconciler rather than ignored — the note the default branch would have set.
    expect(JSON.stringify(captured.body ?? {})).not.toContain("unhandled event");
  });

  it("never promotes a failure from a decline fee that does not name its source transaction", async () => {
    /*
     * The defect this pins, and it was a live one.
     *
     * `handleCardCharge` used to read `data.transaction_id || data.reference || data.id` and
     * match it against the identifiers recorded on a `card_failures` row. Swerv confirmed on
     * 2026-08-31 that none of those three names the declined transaction — they identify the
     * separate fee transaction debited from PulsePay's business wallet — and that there is no
     * field on this event that does.
     *
     * So that lookup could coincidentally match an unrelated failure and charge a customer
     * PulsePay's failed-transaction fee for a decline that was not theirs. This test sets up
     * exactly that coincidence: a recorded failure whose reference is the same string the
     * charge event carries. The failure must stay UNKNOWN and unbilled.
     */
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
          // The fee transaction's own reference, which happens to collide.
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
    // And no customer fee was written against it.
    const fees = await rows(
      `SELECT * FROM card_transactions WHERE type = 'FEE' AND description LIKE '%Failed%'`,
    );
    expect(fees).toHaveLength(0);
  });

  it("promotes a failure when the charge event does name its source transaction", async () => {
    /*
     * The forward-compatible half. Swerv have said they intend to expose an originating
     * transaction id; when they do, promotion should start working with no further release.
     *
     * Asserting it now means the field names are exercised rather than aspirational, and it
     * documents which names the code accepts.
     */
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
          // The field whose NAME asserts the causal link.
          source_transaction_id: "txn_declined_7",
        },
      }),
      makeRes().res,
    );

    const [failure] = await rows("SELECT * FROM card_failures");
    expect(failure.billability).toBe("BILLABLE");
  });

  it("DEFERS an event for a card that is not in virtual_cards, rather than dropping it", async () => {
    /*
     * This assertion used to be `ignored`, and that was the defect.
     *
     * A card id absent from `virtual_cards` is usually PulsePay's OWN card, mid-creation: the
     * provider fires `card.transaction` for the creation minimum while our INSERT is still in
     * flight. Measured in production, the webhook beat the row by 86 ms for
     * `card_19LrkAY4mmCYwPAJ6qzz` and its $1.00 creation credit was dropped permanently.
     *
     * Still no ledger row and still a 200 — the change is that the event is PARKED for replay
     * instead of retired. A card recorded against another issuer is a different case and is
     * still ignored; see the cross-issuer describe below.
     */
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

// ── State events ─────────────────────────────────────────────────────────────

describe("state events delegate to the reconciler", () => {
  it.each(["card.created", "card.freezed", "card.unfreezed", "card.terminated"])(
    "%s reconciles against the issuer rather than trusting the payload",
    async (event) => {
      // Swerv's documented sample for these events literally carries
      // `"status": "STATUS"`, so the payload cannot be trusted for the new state.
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

// ── The confidential event ───────────────────────────────────────────────────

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

// ── Failure behaviour ────────────────────────────────────────────────────────

describe("failure behaviour", () => {
  it("answers 200 and records the failure when processing throws", async () => {
    // Swerv retries non-2xx. A payload that fails will fail identically on every
    // retry, so a 5xx buys nothing and costs an escalating retry storm.
    const { res, captured } = makeRes();
    await handleSwervWebhook(
      makeReq({
        event: "card.transaction",
        // A card_id that exists but an amount that will not coerce, forcing a throw
        // inside processing rather than at the claim.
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
    // The claim is permanent, so a failure needs deliberate replay rather than
    // being silently retried into a duplicate.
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
    /*
     * The code is now DELIVERED to the card owner (by SMS and email) rather than dropped — but it
     * is still never stored, logged, or echoed back. Driven with no customer_id there is nobody to
     * deliver to, so the outcome is `ignored`; either way the code must never appear in the result.
     */
    const outcome = await processSwervEvent("card.contactless.activation", {
      event: "card.contactless.activation",
      data: { activation_code: "999999" },
    });
    expect(outcome.status).toBe("ignored");
    expect(JSON.stringify(outcome)).not.toContain("999999");
  });
});


// ── Cross-issuer safety ──────────────────────────────────────────────────────

describe("a Swerv event must not act on another issuer's card", () => {
  beforeEach(async () => {
    await client.exec(`
      INSERT INTO virtual_cards (user_id, card_id, currency, status, provider, balance)
      VALUES ('${USER_ID}', 'card_other_issuer_1', 'USD', 'active', 'psb', '10.00');
    `);
  });

  it("refuses to record a transaction against another issuer's card, and does NOT defer it", async () => {
    /*
     * `ignored`, deliberately — NOT `deferred`.
     *
     * The distinction matters because the two lookup failures were the same `null` until this
     * incident. An ABSENT row means "wait, our INSERT is in flight". A row that EXISTS and names
     * another issuer means "this will never be ours", and deferring it would retry ten times and
     * then raise a HIGH-severity "unrecorded provider movement" alert about a card Swerv does
     * not hold. That is how a real alert gets trained into noise.
     */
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
    // Rows predating the provider column cannot be attributed; refusing them would
    // strand legitimate events.
    await client.exec(`
      INSERT INTO virtual_cards (user_id, card_id, currency, status, provider, balance)
      VALUES ('${USER_ID}', 'card_legacy_1', 'USD', 'active', NULL, '10.00');
    `);
    await handleSwervWebhook(makeReq(transactionEvent({ card_id: "card_legacy_1" })), makeRes().res);
    expect(await rows("SELECT * FROM card_transactions")).toHaveLength(1);
  });
});

// ── Card balance tracking ────────────────────────────────────────────────────

describe("the card balance follows settled transactions", () => {
  it("debits the card on an approved spend", async () => {
    // Swerv fires card.updated only on funding, so without this the balance is
    // stale-high from the first spend — and cards/withdrawal.ts treats that column
    // as the authority for how much may be withdrawn.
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
    /*
     * Swerv confirmed on 2026-09-01 that `POST /cards/{id}/fund` settles in its own response, so
     * the route credits `virtual_cards.balance` and writes the card-ledger row before this
     * webhook arrives. The event then follows, and the balance adjustment here is a RELATIVE
     * delta — so without a guard the same dollars land twice and the customer holds double the
     * balance PulsePay actually bought at the issuer.
     *
     * The route stores Swerv's `transaction.id` as `provider_ref` on the row it writes, which is
     * what makes the synchronous credit and this event the same event.
     */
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

    // And it does not append a second ledger row for the same funding either.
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
    /* providerReference is reconciliation evidence, so it must never suppress a second event. */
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
    /*
     * Scoped to FUNDING deliberately. A purchase is a different problem with a different answer
     * — `card_webhook_events` already dedupes redeliveries of the same event — and widening this
     * would silently drop a legitimate debit.
     */
    await client.exec(`
      INSERT INTO card_transactions (card_id, user_id, amount, currency, type, status, description, provider_ref)
      VALUES ('${CARD_ID}', '${USER_ID}', '4.0000', 'USD', 'DEBIT', 'SUCCESS', 'A spend', 'txn_shared_id');
    `);
    await handleSwervWebhook(
      makeReq(transactionEvent({ amount: 400, status: "APPROVED", transaction_id: "txn_shared_id" })),
      makeRes().res,
    );
    const [card] = await rows(`SELECT balance FROM virtual_cards WHERE card_id = '${CARD_ID}'`);
    // Debited, not ignored.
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
    // Failure and reversal observations must never masquerade as a successful top-up claim.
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
    // A relative SQL expression rather than read-modify-write, so two events in
    // flight cannot overwrite one another.
    await Promise.all([
      handleSwervWebhook(makeReq(transactionEvent({ amount: 300, reference: "ref_a" })), makeRes().res),
      handleSwervWebhook(makeReq(transactionEvent({ amount: 200, reference: "ref_b" })), makeRes().res),
    ]);
    const [card] = await rows(`SELECT * FROM virtual_cards WHERE card_id = '${CARD_ID}'`);
    expect(Number(card.balance)).toBe(5);
  });
});

// ── Failure classification ───────────────────────────────────────────────────

describe("infrastructure failures ask Swerv to retry", () => {
  it("answers 503 when the event cannot even be recorded", async () => {
    // Reachable for real: runSwervMigrations adds the audit columns and is
    // non-fatal at boot, so if it fails every delivery fails on the claim insert.
    // Answering 200 there would suppress the retry and silently kill the pipeline.
    await client.exec(`ALTER TABLE card_webhook_events DROP COLUMN raw_payload;`);

    const { res, captured } = makeRes();
    await handleSwervWebhook(makeReq(transactionEvent()), res);

    expect(captured.status).toBe(503);
    expect(await rows("SELECT * FROM card_transactions")).toHaveLength(0);
  });

  it("releases the claim and answers 503 when the rollout gate pauses a legacy webhook", async () => {
    /* The deployment trigger deliberately uses a retryable database code. */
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
    // The claim must be gone, so the provider retry is not answered "duplicate".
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
    // A malformed amount will be malformed on every redelivery.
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

// ── Async issuance backfill ──────────────────────────────────────────────────

describe("card.created backfills the details async issuance could not supply", () => {
  const PENDING_CARD = "card_pending_1";

  beforeEach(async () => {
    // Exactly what the create route persists when Swerv's read-back is not ready:
    // a placeholder mask, no expiry, no stored PAN.
    await client.exec(`
      INSERT INTO virtual_cards
        (user_id, card_id, currency, status, provider, balance, masked_number, expiry_month, expiry_year)
      VALUES
        ('${USER_ID}', '${PENDING_CARD}', 'USD', 'pending', 'swerv', '0.00',
         '•••• •••• •••• ••••', NULL, NULL);
    `);
  });

  it("fills in the mask, expiry and encrypted PAN", async () => {
    // Without this the card shows no last four and /reveal returns no PAN for its
    // whole life, on a card that is real and spendable at Swerv.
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
    // Still processed — the reconcile ran; only the backfill was deferred.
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


// ── Withdrawal settlement ────────────────────────────────────────────────────

/**
 * Swerv named the authoritative confirmation of a card withdrawal exactly (2026-08-31):
 * `category: WITHDRAW`, `status: COMPLETED`, `type: DEBIT`. This is the event that credits
 * the customer's naira wallet, so the three conditions are asserted individually — each of
 * them is the difference between paying somebody and not.
 */
describe("a WITHDRAW settlement credits the customer", () => {
  const FX_BASE = 1650;
  const FX_MARKUP = 0.015;
  /** $3 → gross ₦4,950, fee ₦74.25, net ₦4,875.75. */
  const NET_NGN = 4875.75;

  const withdrawEvent = (over: Record<string, unknown> = {}) =>
    transactionEvent({
      category: "WITHDRAW",
      status: "COMPLETED",
      type: "DEBIT",
      transaction_id: "swerv_txn_w1",
      reference: "swerv_ref_w1",
      // $3.00 in minor units.
      amount: 300,
      ...over,
    });

  /** A withdrawal PulsePay has authorised and is waiting on. */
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
    // The withdrawal already wrote its own card-ledger row when it took the hold.
    // Appending another here would double-book the card's history.
    await pendWithdrawal();
    await handleSwervWebhook(makeReq(withdrawEvent()), makeRes().res);

    const txns = await rows(`SELECT * FROM card_transactions ORDER BY id`);
    expect(txns).toHaveLength(1);
    expect(txns[0].status).toBe("SUCCESS");
  });

  it("does not debit the card balance again — the hold already did", async () => {
    await pendWithdrawal(3);
    // 10 - 3 (the hold) = 7. The generic settlement path would take another 3.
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
    /*
     * The event key is `event + transaction_id + status` and nothing else, so a redelivery
     * whose `updated_at` moved is still recognised as the same event. An earlier key that
     * included `updated_at` would have derived a second key here and paid twice.
     */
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
    // Swerv's confirmation is specifically type DEBIT. A WITHDRAW/COMPLETED reporting
    // CREDIT is not the event described, and is not grounds to pay anybody.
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
    expect(Number(card.balance)).toBe(10); // the hold went back
    const [row] = await rows(`SELECT * FROM card_withdrawals`);
    expect(row.status).toBe("FAILED");
  });

  it("does not charge the customer a decline fee for a refused withdrawal", async () => {
    /*
     * The $1.00 fee is for declined SPEND that Swerv may have charged us for. A withdrawal
     * PulsePay instructed and Swerv refused is our request failing; billing the customer
     * for it would be charging them for our own instruction.
     */
    await pendWithdrawal(3);
    await handleSwervWebhook(makeReq(withdrawEvent({ status: "DECLINED" })), makeRes().res);
    expect(await rows("SELECT * FROM card_failures")).toHaveLength(0);
    expect(await rows(`SELECT * FROM transactions WHERE type = 'card_failed_txn_fee'`)).toHaveLength(0);
  });

  it("confirms a settlement reported net of Swerv's own withdrawal fee", async () => {
    /*
     * Swerv returns funds "net of any configured withdrawal fee", so the settled figure can
     * be smaller than what left the card. A strict equality match would refuse every real
     * settlement and every withdrawal would time out — a total failure that would look like
     * a Swerv outage rather than an assumption of ours.
     */
    const id = await pendWithdrawal(3);
    // $3 left the card; $2.50 reached the business balance.
    await handleSwervWebhook(makeReq(withdrawEvent({ amount: 250 })), makeRes().res);

    const [row] = await rows(`SELECT * FROM card_withdrawals WHERE id = ${id}`);
    expect(row.status).toBe("CONFIRMED");
    // The customer is paid the quote for the $3 that left THEIR card.
    expect(await walletBalance()).toBe(NET_NGN);
    // And what Swerv actually settled is recorded, so the spread is reconcilable.
    expect(parseFloat(String(row.provider_settled_amount))).toBe(2.5);
  });

  it("refuses to confirm when more came back than went out", async () => {
    const id = await pendWithdrawal(3);
    await handleSwervWebhook(makeReq(withdrawEvent({ amount: 5000 })), makeRes().res);

    const [row] = await rows(`SELECT * FROM card_withdrawals WHERE id = ${id}`);
    expect(row.status).toBe("PENDING"); // left for the sweeper and a human
    expect(await walletBalance()).toBe(0);
  });

  it("records the provider reference for reconciliation", async () => {
    const id = await pendWithdrawal();
    await handleSwervWebhook(makeReq(withdrawEvent()), makeRes().res);
    const [row] = await rows(`SELECT * FROM card_withdrawals WHERE id = ${id}`);
    expect(row.provider_ref).toBe("swerv_ref_w1");
  });

  it("treats a WITHDRAW with nothing pending as ordinary card history", async () => {
    // A withdrawal made outside PulsePay's flow. It still belongs in the card ledger.
    await handleSwervWebhook(makeReq(withdrawEvent()), makeRes().res);
    const txns = await rows(`SELECT * FROM card_transactions`);
    expect(txns).toHaveLength(1);
    expect(await walletBalance()).toBe(0);
  });
});

// ── A declined SPEND still records a failure, end to end ─────────────────────

describe("a declined spend is recorded, and the delivery succeeds", () => {
  it("answers 200 and writes a failure row keyed on transaction_id", async () => {
    /*
     * This suite previously had no `card_failures` table, so this path was failing on a
     * missing relation and being answered 503 — while the assertions, which only looked at
     * `card_transactions`, still passed. Asserting the response code is what makes the test
     * honest about whether the delivery actually worked.
     */
    const { res, captured } = makeRes();
    await handleSwervWebhook(
      makeReq(
        transactionEvent({
          status: "DECLINED",
          reason: "Insufficient funds",
          transaction_id: "swerv_txn_d1",
          reference: "swerv_ref_d1",
          // $0.50 in minor units — Swerv's own decline fee, per their confirmation, and
          // the evidence that this decline was billable to us.
          charges: 50,
        }),
      ),
      res,
    );

    expect(captured.status).toBe(200);
    const [failure] = await rows("SELECT * FROM card_failures");
    // Keyed on the transaction id Swerv confirmed is unique...
    expect(failure.provider_event_key).toBe("swerv_txn_d1");
    // ...with the reference kept alongside, so a card.charges event naming either can
    // still promote this failure to billable.
    expect(failure.provider_reference).toBe("swerv_ref_d1");
    expect(failure.category).toBe("INSUFFICIENT_FUNDS");
    expect(failure.billability).toBe("BILLABLE");
    expect(parseFloat(String(failure.provider_charge_amount))).toBe(0.5);
  });

  it("does NOT bill the customer for a decline whose reason we cannot classify", async () => {
    /*
     * Swerv confirmed a billable decline costs us $0.50 whether it comes off the card or
     * the business wallet. That is not sufficient reason to pass a $1.00 fee to the
     * customer: with no interpretable reason the failure is `OTHER`, which the policy floor
     * never bills. PulsePay absorbs the $0.50 rather than charging a customer for a
     * refusal it cannot explain to them.
     */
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


/*
 * ── The card balance, and the funding that was counted twice ──────────────────
 *
 * A customer reported "$2 was taken for a $1 withdrawal". It was not a double debit:
 * the issuer's own sequence was correct throughout, and our stored balance was one
 * funding too high, so correcting it at the moment of a real $1 debit looked like a
 * $2.41 deduction.
 *
 * PRODUCTION VERIFIED from `card_webhook_events` for card_19LrkAY4mmCYwPAJ6qzz on
 * 2026-09-09. Every payload below is that inbox's `raw_payload`, with its real
 * figures — including the binary dust in 3.9299999999999997, which is what the
 * issuer actually sent:
 *
 *   18:00:04.535  card.updated      balance := 3.93
 *   18:00:04.538  card.transaction  CREDIT 1.41 FUNDING, card_balance 3.93
 *   18:02:39.716  card.updated      balance := 5.34
 *   18:02:39.721  card.transaction  CREDIT 1.41 FUNDING, card_balance 5.34
 *   18:03:54.997  card.updated      balance := 4.34
 *   18:03:54.994  card.transaction  DEBIT 0.995 WITHDRAW, card_balance 4.34
 *
 * These run with SWERV_AMOUNT_UNIT=major, which is what production is set to and is
 * what makes 1.41 on the wire mean $1.41. The fixtures elsewhere in this file use
 * minor units deliberately; that difference is the reason each test here sets the
 * variable explicitly rather than relying on the ambient default.
 */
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
    /*
     * The defect, at its smallest. Both events describe ONE $1.41 funding, and both
     * carry the issuer's post-funding figure of 3.93. Before the fix this ended at
     * 5.34 — the issuer's balance plus the funding that was already inside it.
     */
    await handleSwervWebhook(makeReq(cardUpdated(3.9299999999999997)), makeRes().res);
    await handleSwervWebhook(
      makeReq(funding({ transaction_id: "txn_1", reference: "ref_v4x3rpa9dEYzxSB5thqU", card_balance: 3.9299999999999997 })),
      makeRes().res,
    );

    expect(await balanceNow()).toBeCloseTo(3.93, 2);
  });

  it("reaches the same balance whichever of the two lands first", async () => {
    /*
     * The property that makes the fix a fix rather than a reordering. With one writer
     * relative and one absolute, `+delta` after the set double-counted and `+delta`
     * before it was discarded — so the stored balance depended on millisecond
     * delivery order. Two absolute reads of the same authority cannot disagree.
     */
    await handleSwervWebhook(
      makeReq(funding({ transaction_id: "txn_2", reference: "ref_order_a", card_balance: 3.93 })),
      makeRes().res,
    );
    await handleSwervWebhook(makeReq(cardUpdated(3.93)), makeRes().res);

    expect(await balanceNow()).toBeCloseTo(3.93, 2);
  });

  it("replays the whole reported incident and lands where the issuer did", async () => {
    /*
     * Two fundings and a withdrawal, in the order production received them. The
     * customer saw $6.75 then $4.34 and reported losing $2.41 on a $1 withdrawal.
     * The issuer never agreed with $6.75.
     */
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

    // The $1.00 withdrawal: 0.995 plus 0.005 of charges, exactly as Swerv sent it.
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

    /*
     * $4.34, which is $5.34 − $1.00. The withdrawal was always correct; only the
     * number it was subtracted from in the customer's eyes was not.
     */
    expect(await balanceNow(), "after the withdrawal").toBeCloseTo(4.34, 2);
  });

  it("is idempotent, where adding an amount never could be", async () => {
    /*
     * A redelivery is already blocked by the `event_key` UNIQUE index, so this is
     * defence in depth rather than the primary guard — but an absolute write means a
     * second application of the same event is a no-op even if that index is ever
     * bypassed, whereas a second increment silently invents money.
     */
    const event = funding({ transaction_id: "txn_3", reference: "ref_replay", card_balance: 3.93 });
    await handleSwervWebhook(makeReq(event), makeRes().res);
    await handleSwervWebhook(makeReq(event), makeRes().res);

    expect(await balanceNow()).toBeCloseTo(3.93, 2);
  });

  it("still records the movement on the card's own ledger", async () => {
    /*
     * The balance is a read-through of the issuer; the `card_transactions` row is our
     * record that the movement happened. Taking the issuer's figure must not quietly
     * stop writing the ledger — that would trade a visible wrong number for an
     * invisible missing one.
     */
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
    /*
     * `card_balance` is absent from Swerv's published sample, so a delivery without it
     * is possible and must still keep the balance moving in the right direction.
     */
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
    /*
     * A decline moves no money, so there is no delta to apply — but the issuer still
     * states the card's balance, and a read-through of their figure is never worse
     * than the value we are holding. This is the case the original relative form could
     * not use at all.
     */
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
          /*
           * Dated AFTER the `card.updated` above. The shared fixture's default timestamp is
           * 2026-08-31, which the stale-event guard now correctly rejects as older than the
           * balance already stored — so the timestamp has to say what the test means: this
           * decline is the newer word on the card.
           */
          created_at: "2026-09-09T19:00:00Z",
          updated_at: "2026-09-09T19:00:00Z",
        }),
      ),
      makeRes().res,
    );

    expect(await balanceNow()).toBeCloseTo(7.5, 2);
  });
});


// ── Ordering, duplication and staleness ──────────────────────────────────────
/**
 * The provider gives NO ordering guarantee, and two of its events carry a balance.
 *
 * `card.updated` and `card.transaction` are fired for one movement within milliseconds of each
 * other, both carry an authoritative figure (`balance` and `card_balance` respectively), and a
 * retry can redeliver either at any later moment. Production shows the pairs arriving in both
 * orders and within the same millisecond — inbox rows 44/45 share a `received_at`.
 *
 * So every combination has to be harmless. These eight cases are that matrix: each ordering,
 * each duplication, and each event arriving LATE — after a newer figure is already stored.
 *
 * The guard is `virtual_cards.balance_synced_at`, which holds the PROVIDER's event time rather
 * than ours. A receipt clock cannot do this job: both handlers would stamp `new Date()`, so two
 * deliveries that crossed in flight would be indistinguishable, and the later-arriving older
 * event would win.
 */
describe("out-of-order, duplicate and stale balance events", () => {
  const EARLY = "2026-09-09T18:00:00Z";
  const LATE = "2026-09-09T18:05:00Z";

  /** `card.updated` carries `balance`; wire values are minor units here (unit tests set 7525 = $75.25). */
  const updated = (balance: number, at: string) => ({
    event: "card.updated",
    data: { id: CARD_ID, balance, status: "ACTIVE", updated_at: at },
  });

  /**
   * `card.transaction` carries `card_balance` — the issuer's balance AFTER this movement — which
   * the handler writes absolutely for a settled funding.
   */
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

  // ── 1. updated BEFORE transaction ──────────────────────────────────────────
  it("1. card.updated then card.transaction — the later figure stands", async () => {
    await deliver(updated(5000, EARLY));
    expect(await balance()).toBe(50);
    await deliver(funding(6000, LATE));
    expect(await balance()).toBe(60);
  });

  // ── 2. transaction BEFORE updated ──────────────────────────────────────────
  it("2. card.transaction then card.updated — the later figure stands", async () => {
    await deliver(funding(6000, EARLY));
    expect(await balance()).toBe(60);
    await deliver(updated(7000, LATE));
    expect(await balance()).toBe(70);
  });

  // ── 3. duplicate updated ───────────────────────────────────────────────────
  it("3. the same card.updated twice is harmless — one effect, second answered duplicate", async () => {
    await deliver(updated(5000, EARLY));
    const { res, captured } = makeRes();
    await handleSwervWebhook(makeReq(updated(5000, EARLY)), res);

    expect(captured.status).toBe(200);
    expect((captured.body as any).duplicate).toBe(true);
    expect(await balance()).toBe(50);
    // And exactly one inbox row, because the event key is identical.
    expect(await rows(`SELECT * FROM card_webhook_events WHERE event_type = 'card.updated'`)).toHaveLength(1);
  });

  // ── 4. duplicate transaction ───────────────────────────────────────────────
  it("4. the same card.transaction twice writes ONE ledger row and credits once", async () => {
    await deliver(funding(6000, EARLY));
    await deliver(funding(6000, EARLY));

    expect(await rows("SELECT * FROM card_transactions")).toHaveLength(1);
    expect(await balance()).toBe(60);
  });

  // ── 5. DELAYED updated — arrives after a newer balance is stored ───────────
  it("5. a stale card.updated does NOT roll the balance backwards", async () => {
    await deliver(updated(7000, LATE));
    expect(await balance()).toBe(70);

    /*
     * The same movement redelivered after a retry, describing 18:00 while 18:05 is stored.
     * A different event key, so idempotency does not save us — only the event-time guard does.
     */
    await deliver(updated(5000, EARLY));
    expect(await balance()).toBe(70);
    expect(await syncedAt()).toBe(new Date(LATE).toISOString());
  });

  // ── 6. DELAYED transaction — same, through the other handler ──────────────
  it("6. a stale card.transaction does NOT roll the balance backwards", async () => {
    await deliver(updated(7000, LATE));
    expect(await balance()).toBe(70);

    await deliver(funding(5000, EARLY));
    expect(await balance()).toBe(70);
  });

  // ── 7 & 8. freeze / unfreeze must not touch money, and a stale update after
  //          one must not either ────────────────────────────────────────────
  it("7. freeze then a stale card.updated leaves the monetary balance alone", async () => {
    await deliver(updated(7000, LATE));
    await deliver({ event: "card.freezed", data: { id: CARD_ID, card_id: CARD_ID } });

    /*
     * PROVIDER VERIFIED 2026-09-09 on a fresh NGN card: freeze and unfreeze moved the issuer
     * balance not at all (501 before, 501 while frozen, 501 after). So a freeze changing a
     * balance would be PulsePay's doing, not the issuer's — which is what the ₦3,000 → ₦1
     * report looked like from the outside and was not.
     */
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
    /*
     * `>=`, not `>`. Swerv fire `card.updated` and `card.transaction` for the same movement with
     * the same `updated_at`, and inbox rows 44/45 in production share a `received_at` to the
     * millisecond. A strict `>` would drop the second of the pair — which is the one that
     * writes the LEDGER row.
     */
    await deliver(updated(6000, EARLY));
    await deliver(funding(6000, EARLY));

    expect(await balance()).toBe(60);
    expect(await rows("SELECT * FROM card_transactions")).toHaveLength(1);
  });
});

// ── The race that lost $1.00 ──────────────────────────────────────────────────
/**
 * A provider event naming a card PulsePay has not INSERTed yet is OURS, not a stranger's.
 *
 * EVIDENCE, production `card_webhook_events`:
 *
 *   row 18  card.transaction  card_19LrkAY4mmCYwPAJ6qzz  received 17:19:35.283
 *           virtual_cards.created_at for that card         written  17:19:35.369   → webhook won by 86 ms
 *           process_status 'ignored', process_error 'card … is not in virtual_cards'
 *           payload: amount 1, category FUNDING, currency USD, ref_gSw6EwyGpCxcBJY3T1vh
 *
 *   row 19  card.transaction  card_nHfPo6M13UmSuaT7hR8f  received 19:32:42.182
 *           virtual_cards.created_at for that card         written  19:32:41.967   → row won by 214 ms
 *           process_status 'processed' → ledger row 11 exists
 *
 * The USD card's $1.00 creation credit is missing from its ledger to this day; the NGN card's
 * ₦1 is present. Same code, opposite accounting, decided by network timing. These tests pin the
 * fix: park it, retry it, and never silently drop a money-bearing event again.
 */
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
    /*
     * This is the whole point, stated as a test: the ONLY difference between the USD card losing
     * its dollar and the NGN card keeping its naira was whether the row existed yet. With the
     * card present the identical delivery records the credit, so the replay sweep turns the
     * former into the latter.
     */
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


// ── Funding transaction identity through the direct dispatcher ───────────────
/**
 * A replayed funding must apply once by exact provider transaction id. The reconciliation
 * reference is retained on the row but never suppresses another event. Legacy provider_ref rows
 * interoperate only when route-owned source/FX evidence proves that the legacy value is the
 * synchronous route's issuer transaction id.
 */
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
    /*
     * Driven through `processSwervEvent` directly rather than `handleSwervWebhook`, because the
     * inbox's `event_key` UNIQUE would mask the defect at the HTTP layer — which is exactly why
     * it survived. The replay sweep calls this function.
     */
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
