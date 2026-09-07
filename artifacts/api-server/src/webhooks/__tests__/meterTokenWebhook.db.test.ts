/**
 * 9PSB's `meterToken` webhook: the only route by which a slow electricity token can reach us.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why this is a money-safety test even though no money moves
 *
 * A prepaid electricity token IS the thing the customer paid for. Lose it and they have been debited
 * for nothing they can use, and unlike a failed vend there is nothing to refund against — the disco
 * vended, our float paid, and the only copy of the token was in a webhook we dropped.
 *
 * Three measured facts make that a live risk rather than a hypothetical:
 *
 *   1. A 9PSB electricity vend answers `202 Transaction in progress` at ~20s. Settling later is the
 *      NORMAL path for this product.
 *   2. `billspayment/status` returns `{ transactionStatus, description }` and NO token. So a requery
 *      can tell us the vend succeeded and still never yield the token.
 *   3. Therefore this webhook is the ONLY way a token for a slow vend can reach us. There is no
 *      second chance and no recovery path.
 *
 * ## The bug this file was written against
 *
 * Before the `meter-token` branch existed, the payload
 *
 *     { billerId, customerId, customerName, reference, tokenDetails, debitAccount }
 *
 * carried no `amount`, no `accountnumber`, and no `accountNumber` + `status` pair. It therefore fell
 * through every classifier to `unknown`, failed the `mentionsMoney` test, and was classified `ignored`
 * — which is ACKED 200 with our success envelope and dropped. 9PSB would have counted the notification
 * delivered, never retried, and the customer's token would have been destroyed by a handler reporting
 * success. `classifies the documented payload, and does not silently ignore it` is that bug.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

// Valid credential. Authentication itself is covered by the existing PSB webhook suites.
vi.mock("../../security.js", () => ({ verifyPsbWebhookBasicAuth: () => true }));
vi.mock("../../security", () => ({ verifyPsbWebhookBasicAuth: () => true }));
vi.mock("../../fees", () => ({ computeInboundFee: async () => 0 }));
vi.mock("../../notifications", () => ({
  createNotification: async () => undefined,
  notifyUser: async () => undefined,
}));
/*
 * The requery 9PSB's docs demand for INFLOWS. Stubbed to prove a negative: a token notification must
 * never call it, because it is the money path.
 */
const notificationRequery = vi.fn(async () => ({ responseCode: "00", data: { amount: "100.00" } }));
vi.mock("../../psb-waas.js", () => ({
  notificationRequery,
  upgradeStatus: async () => ({ status: "SUCCESS", data: { status: "APPROVED" } }),
}));

const { handleInboundWebhook } = await import("../handleInboundWebhook.js");
const { PsbInboundWebhook } = await import("../PsbInboundWebhook.js");
const { METER_TOKEN_COLUMNS_SQL } = await import("../../migrate_meter_token.js");
const { billReference, transactionIdFromBillReference, billKindFromReference } = await import(
  "../../psb-bills.js"
);

const provider = new PsbInboundWebhook();

/** 9PSB's documented payload, verbatim from the spec they sent. */
const meterTokenPayload = (over: Record<string, unknown> = {}) => ({
  eventType: "meterToken",
  billerId: "BP-IKEJA",
  customerId: "45106712345",
  customerName: "ADA OBI",
  reference: billReference("electricity", 8001),
  tokenDetails: "0123 4567 8901 2345 6789",
  debitAccount: "1100011303",
  ...over,
});

/** A minimal Express req/res pair that records what was sent. */
function reqRes(body: unknown) {
  const sent: { status?: number; json?: any } = {};
  const req: any = {
    body,
    query: {},
    headers: { authorization: "Basic dXNlcjpwYXNz" },
    rawBody: JSON.stringify(body),
    ip: "127.0.0.1",
    get: () => undefined,
  };
  const res: any = {
    headersSent: false,
    status(code: number) {
      sent.status = code;
      return this;
    },
    json(payload: any) {
      sent.json = payload;
      this.headersSent = true;
      return this;
    },
  };
  return { req, res, sent };
}

/** The handler acks and then works in setImmediate, so a test has to wait past the ack. */
const settle = () => new Promise((r) => setTimeout(r, 30));

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE wallets (
      id serial PRIMARY KEY, user_id text NOT NULL,
      balance numeric(14,2) NOT NULL DEFAULT 0, currency text NOT NULL DEFAULT 'NGN'
    );
    CREATE TABLE transactions (
      id                            serial PRIMARY KEY,
      wallet_transaction_reference  uuid NOT NULL DEFAULT gen_random_uuid(),
      gateway_transaction_reference text,
      from_wallet_id integer, to_wallet_id integer,
      amount numeric(10,2) NOT NULL,
      available_balance_before numeric(10,2), available_balance_after numeric(10,2),
      type text NOT NULL, direction text, status text NOT NULL, note text,
      created_at timestamp NOT NULL DEFAULT now(),
      assigned_admin_id text, transfer_note text, bill_provider text,
      reconciliation_status text, last_requery_at timestamp,
      requery_attempts integer NOT NULL DEFAULT 0,
      provider_status text, reconciliation_note text
    );
    CREATE TABLE webhook_logs (
      id serial PRIMARY KEY, provider text NOT NULL, event_ref text NOT NULL,
      event_type text, status text NOT NULL DEFAULT 'processed',
      processed_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX webhook_logs_provider_event_ref_idx ON webhook_logs (provider, event_ref);
    CREATE TABLE webhook_queue (
      id serial PRIMARY KEY, provider text NOT NULL, payload text, headers text,
      status text NOT NULL DEFAULT 'pending', attempts integer NOT NULL DEFAULT 0,
      last_error text, processed_at timestamp, created_at timestamp DEFAULT now()
    );
  `);
  // The columns under test come from the migration itself, not a hand-copied version of it.
  for (const stmt of METER_TOKEN_COLUMNS_SQL) await client.exec(stmt);
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  notificationRequery.mockClear();
  await client.exec(`
    DELETE FROM webhook_queue; DELETE FROM webhook_logs;
    DELETE FROM transactions; DELETE FROM wallets;
    ALTER SEQUENCE wallets_id_seq RESTART WITH 1;
    INSERT INTO wallets (user_id, balance) VALUES ('u-ada', 5000.00);
  `);
});

/** An electricity vend already debited and left `processing`, which is the case this webhook serves. */
async function seedElectricity(id = 8001, over: { type?: string; status?: string; token?: string } = {}) {
  await client.query(
    `INSERT INTO transactions
       (id, gateway_transaction_reference, from_wallet_id, amount, type, direction, status, note,
        bill_provider, meter_token)
     VALUES ($1, $2, 1, 5000.00, $3, 'DEBIT', $4, 'Electricity', 'psb', $5)`,
    [id, billReference("electricity", id), over.type ?? "electricity", over.status ?? "processing", over.token ?? null],
  );
}

const rowOf = async (id: number) =>
  (
    await client.query<{ status: string; meter_token: string | null; meter_token_at: string | null; amount: string }>(
      `SELECT status, meter_token, meter_token_at, amount FROM transactions WHERE id = $1`,
      [id],
    )
  ).rows[0]!;

const balance = async () =>
  (await client.query<{ balance: string }>(`SELECT balance FROM wallets WHERE id = 1`)).rows[0]!.balance;

const logs = async () =>
  (
    await client.query<{ event_ref: string; event_type: string; status: string }>(
      `SELECT event_ref, event_type, status FROM webhook_logs ORDER BY id`,
    )
  ).rows;

// ══════════════════════════════════════════════════════════════════════════════

describe("classification", () => {
  const parse = (body: any, query: any = {}) =>
    provider.parse({ body, query, headers: {}, rawBody: JSON.stringify(body) } as any);

  it("classifies the documented payload, and does not silently ignore it", () => {
    /*
     * THE bug. `ignored` is acked 200 with the success envelope, so 9PSB stops retrying and the token
     * is destroyed by a handler that reported success. Since this is the only route a slow vend's token
     * can travel, "ignored" here means the customer never gets what they paid for.
     */
    const evt = parse(meterTokenPayload());
    expect(evt.kind).toBe("meter_token");
    expect(evt.kind).not.toBe("ignored");
    expect(evt.meterToken).toBe("0123 4567 8901 2345 6789");
    expect(evt.meterCustomerId).toBe("45106712345");
    expect(evt.meterBillerId).toBe("BP-IKEJA");
  });

  it("recognises it by shape even without the eventType field", () => {
    /*
     * Their spec names `eventType`, but 9PSB's samples have omitted documented fields before — the
     * whole reason `detectEvent` reads shape rather than trusting the `?event=` hint. A payload with a
     * token and a reference is a token notification whatever it calls itself.
     */
    const { eventType, ...withoutType } = meterTokenPayload() as any;
    expect(parse(withoutType).kind).toBe("meter_token");
  });

  it("recognises it by eventType even if the shape changes", () => {
    const evt = parse({ eventType: "meterToken", reference: billReference("electricity", 8001) });
    expect(evt.kind).toBe("meter_token");
  });

  it("keys idempotency on their echo of our reference, namespaced", () => {
    /*
     * `reference` is our own reference echoed back, so it is already unique per transaction and stable
     * across their retries — exactly what the mutex needs. Namespaced so it cannot collide with an
     * inflow's nipsessionid in the same (provider, event_ref) unique index.
     */
    const evt = parse(meterTokenPayload());
    expect(evt.providerRef).toBe(`metertoken:${billReference("electricity", 8001)}`);
    expect(evt.merchantRef).toBe(billReference("electricity", 8001));
  });

  it("carries no amount, because the payload has none", () => {
    /*
     * A zero here would put a money field on an event that moves none, and a later reader would treat
     * it as real. Absent is the honest value.
     */
    expect(parse(meterTokenPayload()).amount).toBeUndefined();
  });

  it("is still recognised when the reference carries 9PSB's own PPY- prefix", () => {
    const evt = parse(meterTokenPayload({ reference: `PPY-${billReference("electricity", 8001)}` }));
    expect(evt.kind).toBe("meter_token");
    expect(transactionIdFromBillReference(evt.merchantRef)).toBe(8001);
  });

  it("does not swallow an inflow that happens to mention a token", () => {
    /*
     * The ordering risk in the other direction. A money-bearing payload must never be diverted into the
     * token branch, because the token branch credits nothing — that would silently drop a real deposit.
     */
    const inflow = parse({
      amount: "5000.00",
      accountnumber: "1100011303",
      nipsessionid: "999000111222333444555666777888999",
      narration: "Trf from ADA",
    });
    expect(inflow.kind).toBe("bank_credit");
  });
});

describe("the acknowledgement 9PSB requires", () => {
  it("is byte-for-byte the envelope in their spec", async () => {
    /*
     * Their integration guide: deviating makes 9PSB retry up to ten times. `status` is lowercase
     * deliberately — the v3 PDF said "SUCCESS" and the integration guide won.
     */
    await seedElectricity();
    const { req, res, sent } = reqRes(meterTokenPayload());
    await handleInboundWebhook(provider as any, req, res);
    await settle();

    expect(sent.status).toBe(200);
    expect(sent.json).toEqual({ success: true, status: "success", code: "00", message: "Acknowledged" });
  });
});

describe("recording the token", () => {
  it("writes it to the transaction the reference names", async () => {
    await seedElectricity();
    const { req, res } = reqRes(meterTokenPayload());
    await handleInboundWebhook(provider as any, req, res);
    await settle();

    const row = await rowOf(8001);
    expect(row.meter_token).toBe("0123 4567 8901 2345 6789");
    expect(row.meter_token_at).toBeTruthy();
  });

  it("correlates a reference carrying 9PSB's PPY- prefix", async () => {
    /*
     * Not defensive programming. 9PSB stores our reference prefixed — visible in their own error
     * messages, "Transaction with reference 'PPY-9PA…' not found" — so a notification generated from
     * their records can arrive in the prefixed form while everything we send uses the bare one.
     * Stripping it is the difference between recognising their notification and dropping it.
     */
    await seedElectricity();
    const { req, res } = reqRes(
      meterTokenPayload({ reference: `PPY-${billReference("electricity", 8001)}` }),
    );
    await handleInboundWebhook(provider as any, req, res);
    await settle();

    expect((await rowOf(8001)).meter_token).toBe("0123 4567 8901 2345 6789");
  });

  it("moves no money and does not touch the ledger status", async () => {
    /*
     * The guarantee that makes it safe to accept this from an endpoint authenticated only by a shared
     * Basic Auth credential with no signature. A token arriving is strong evidence the vend landed —
     * and acting on strong evidence rather than a verdict is the mistake this codebase has already paid
     * for. The reconciler decides `status`, on an authenticated server-to-server requery.
     */
    await seedElectricity();
    const before = await balance();

    const { req, res } = reqRes(meterTokenPayload());
    await handleInboundWebhook(provider as any, req, res);
    await settle();

    const row = await rowOf(8001);
    expect(row.status).toBe("processing");
    expect(row.amount).toBe("5000.00");
    expect(await balance()).toBe(before);
  });

  it("never calls the money requery", async () => {
    // `notificationRequery` is the inflow confirmation path. A token notification must not enter it.
    await seedElectricity();
    const { req, res } = reqRes(meterTokenPayload());
    await handleInboundWebhook(provider as any, req, res);
    await settle();
    expect(notificationRequery).not.toHaveBeenCalled();
  });

  it("creates no new ledger row", async () => {
    await seedElectricity();
    const { req, res } = reqRes(meterTokenPayload());
    await handleInboundWebhook(provider as any, req, res);
    await settle();
    const n = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM transactions`);
    expect(n.rows[0]!.n).toBe(1);
  });
});

describe("idempotency", () => {
  it("is unchanged by a redelivery of the same notification", async () => {
    /*
     * 9PSB retries up to ten times. The mutex stops the second attempt reaching the handler at all, and
     * the conditional write would stop it anyway — belt and braces, because a token is the one thing
     * here that cannot be reissued.
     */
    await seedElectricity();
    for (let i = 0; i < 3; i++) {
      const { req, res } = reqRes(meterTokenPayload());
      await handleInboundWebhook(provider as any, req, res);
      await settle();
    }
    const row = await rowOf(8001);
    expect(row.meter_token).toBe("0123 4567 8901 2345 6789");
    expect((await logs()).filter((l) => l.status === "processed").length).toBeGreaterThan(0);
  });

  it("keeps the FIRST token and refuses to overwrite it with a different one", async () => {
    /*
     * The first token recorded is the one the customer has already been shown. Overwriting it would
     * change the number under them — and if the second value were wrong they would hold a token that
     * opens nothing, with no record of the one that did. Reported rather than resolved: only somebody
     * with the disco's records can say which the meter will accept.
     */
    await seedElectricity(8001, { token: "1111 1111 1111 1111 1111" });
    const { req, res } = reqRes(meterTokenPayload({ tokenDetails: "2222 2222 2222 2222 2222" }));
    await handleInboundWebhook(provider as any, req, res);
    await settle();

    expect((await rowOf(8001)).meter_token).toBe("1111 1111 1111 1111 1111");
  });
});

describe("the three refusals — each releases the mutex so 9PSB retries", () => {
  /*
   * `failed` renames the event_ref out of the way, freeing it for the provider's next attempt. For
   * everything else in this pipeline a released mutex risks a double credit; for a token it costs
   * nothing, because writing the same token twice is writing it once. NOT retrying costs the customer
   * their electricity, so the asymmetry runs the other way here.
   */
  const released = async () => (await logs()).some((l) => l.event_ref.startsWith("released:"));

  it("refuses a reference it cannot decode, rather than guessing a transaction", async () => {
    /*
     * Guessing would write one customer's token onto another customer's row: lost for the payer AND
     * handed to somebody else. The token stays in the error log, which is deliberately the one place it
     * is written in full — if we cannot identify the transaction, that line is the only surviving copy
     * of something a customer paid for.
     */
    await seedElectricity();
    const { req, res, sent } = reqRes(meterTokenPayload({ reference: "NOT-A-REFERENCE" }));
    await handleInboundWebhook(provider as any, req, res);
    await settle();

    expect((await rowOf(8001)).meter_token).toBeNull();
    expect(await released()).toBe(true);
    // Still acked, because 9PSB requires the envelope; the mutex release is what invites the retry.
    expect(sent.json).toMatchObject({ code: "00" });
  });

  it("refuses a payload with no token in it", async () => {
    await seedElectricity();
    const { req, res } = reqRes(meterTokenPayload({ tokenDetails: "" }));
    await handleInboundWebhook(provider as any, req, res);
    await settle();

    expect((await rowOf(8001)).meter_token).toBeNull();
    expect(await released()).toBe(true);
  });

  it("refuses a reference whose own product letter is not electricity", async () => {
    /*
     * Caught BEFORE the database is touched, from the reference itself. `9PA…` is an airtime reference,
     * so a meter token quoting one means the correlation is wrong at the provider's end — and a token
     * does not belong on an airtime purchase.
     *
     * Distinct from the test below, which is the same refusal reached from the other direction. This
     * one checks what the REFERENCE claims; that one checks what the ROW actually is. A mutation
     * removing this early check left the suite green until this test existed, because the conditional
     * write's own `type = 'electricity'` clause was covering for it — defence in depth is only
     * defensible when each layer is independently pinned.
     */
    /*
     * The row this airtime reference decodes to is an ELECTRICITY vend. That is what makes this the
     * case where the two layers genuinely differ, and it is the only reason the early check is not
     * redundant: the conditional write's `type = 'electricity'` clause would be satisfied and the token
     * would be written, on the strength of a reference we have already established is inconsistent with
     * itself.
     *
     * Verified by mutation — removing the early check makes this test fail while every other refusal
     * still passes, because for all of those the database clause covers it.
     */
    await seedElectricity(8002);
    const { req, res } = reqRes(meterTokenPayload({ reference: billReference("airtime", 8002) }));
    await handleInboundWebhook(provider as any, req, res);
    await settle();

    expect((await rowOf(8002)).meter_token).toBeNull();
    expect(await released()).toBe(true);
  });

  it("refuses when the ROW is not electricity, even if the reference says it is", async () => {
    /*
     * The same refusal from the other direction: an electricity-shaped reference pointing at a row that
     * is not an electricity vend. Reached through the conditional write rather than the early check, so
     * both layers are covered independently.
     */
    await seedElectricity(8001, { type: "airtime" });
    const { req, res } = reqRes(meterTokenPayload());
    await handleInboundWebhook(provider as any, req, res);
    await settle();

    expect((await rowOf(8001)).meter_token).toBeNull();
    expect(await released()).toBe(true);
  });

  it("refuses when the reference names a transaction that does not exist", async () => {
    const { req, res } = reqRes(meterTokenPayload({ reference: billReference("electricity", 999999) }));
    await handleInboundWebhook(provider as any, req, res);
    await settle();
    expect(await released()).toBe(true);
  });
});

/**
 * The decoder, on its own.
 *
 * Every case here is a refusal rather than a coercion, because the only caller uses the answer to
 * decide whose ledger row receives something worth money.
 */
describe("decoding a 9PSB bill reference back to a transaction", () => {
  it("round-trips every product", () => {
    for (const kind of ["airtime", "data", "electricity", "cable"] as const) {
      for (const id of [1, 42, 8001, 999999999]) {
        expect(transactionIdFromBillReference(billReference(kind, id))).toBe(id);
        expect(billKindFromReference(billReference(kind, id))).toBe(kind);
      }
    }
  });

  it("strips 9PSB's PPY- prefix, in any casing", () => {
    const ref = billReference("electricity", 8001);
    expect(transactionIdFromBillReference(`PPY-${ref}`)).toBe(8001);
    expect(transactionIdFromBillReference(`ppy-${ref}`)).toBe(8001);
    expect(billKindFromReference(`PPY-${ref}`)).toBe("electricity");
  });

  it("strips only one prefix, and only at the start", () => {
    const ref = billReference("electricity", 8001);
    expect(transactionIdFromBillReference(`PPY-PPY-${ref}`)).toBeNull();
    expect(transactionIdFromBillReference(`${ref}-PPY`)).toBeNull();
  });

  it("refuses anything that is not one of our references", () => {
    for (const bad of [
      null,
      undefined,
      "",
      "   ",
      "NOT-A-REFERENCE",
      "9PA00000000000001", // 17 chars — one short
      "9PA0000000000000012", // 19 chars — one long
      "9PZ000000000008001", // unknown product letter
      "FWE000000000008001", // Flutterwave's namespace
      "202609070749VTA0000000100", // a VTpass request id
      "9PE00000000000800x", // not all digits
      "9PE 00000000008001",
    ]) {
      expect(transactionIdFromBillReference(bad as string), `${bad} should not decode`).toBeNull();
    }
  });

  it("refuses a zero or negative id rather than returning one", () => {
    expect(transactionIdFromBillReference("9PE000000000000000")).toBeNull();
  });

  it("does not accept exponent or whitespace forms that Number() would", () => {
    /*
     * `Number("1e5")` is 100000 and `Number(" 12 ")` is 12. Either would silently name a real but wrong
     * transaction, which is the failure this decoder exists to prevent.
     */
    expect(transactionIdFromBillReference("9PE0000000000001e5")).toBeNull();
    expect(transactionIdFromBillReference("9PE0000000000 8001")).toBeNull();
  });
});
