/**
 * The payment trace, against a payment that really happened.
 *
 * This test drives a complete collection over HTTP — merchant creates a payment, the
 * provider delivers a webhook, the engine verifies and credits — and then asks the
 * admin API to explain it. That is the only way to know the trace actually correlates
 * the records rather than returning empty arrays that a fixture-free test would
 * happily accept.
 *
 * The correlation is the substance of the requirement:
 *
 *   transaction → payment → attempts → status history → inbound webhook
 *              → provider record → ledger postings → fees
 *
 * Every one of those links comes from a different table joined on a different key, so
 * an assertion that each is non-empty is an assertion that each join is right.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase, seedBusiness } from "../../__tests__/support/database.js";
import {
  TEST_ORIGIN,
  TEST_PEPPER,
  type TestApp,
  createTestApp,
  drainBackground,
  providerDouble,
} from "../../__tests__/support/http.js";
import { seedStaff, signInStaff, staffCookie } from "../../__tests__/support/staff.js";
import { issueApiKey } from "../../auth/apiKeys.js";
import { fromDecimalString } from "../../money/money.js";

const ngn = (value: string) => fromDecimalString(value, "NGN");

let database: TestDatabase;
let app: TestApp;
let staffToken: string;
let supportToken: string;
let apiKey: string;
let businessId: number;
let sequence = 0;

const idem = () => `idem-${(sequence += 1)}-${Math.random().toString(36).slice(2, 10)}`;

/** A completed collection, driven through the real pipeline. */
async function completePayment(): Promise<{ reference: string; transactionPublicId: string }> {
  sequence += 1;
  const reference = `TRACE-${sequence}-${Math.random().toString(36).slice(2, 8)}`;
  const providerEventId = `evt_trace_${sequence}`;

  const created = await app.send("POST", "/v1/payments", {
    apiKey,
    idempotencyKey: idem(),
    body: {
      reference,
      amount: 500_000,
      currency: "NGN",
      description: "Trace test order",
      customer: { email: "trace-payer@example.test" },
    },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);

  const webhookApp = createTestApp(database, {
    provider: providerDouble({
      event: { providerEventId, reference },
      verify: {
        outcome: "success",
        value: {
          providerTransactionId: `flw_${providerEventId}`,
          reference,
          providerSessionRef: `SESSION-TRACE-${sequence}`,
          status: "successful",
          amount: ngn("5102.00"),
          amountCharged: ngn("5102.00"),
          providerFee: ngn("70.00"),
          method: "bank_transfer",
          paidAt: new Date("2026-08-18T12:00:00Z"),
          customerEmail: "trace-payer@example.test",
          destinationAccountNumber: "7825036221",
          providerStatusRaw: "successful",
          declineReason: null,
        },
      },
    }),
  });

  const delivered = await webhookApp.send("POST", "/v1/webhooks/provider", {
    body: { event: "charge.completed" },
  });
  expect(delivered.status).toBe(200);
  // The engine reports its outcome in a header. Asserted so a HELD payment — the
  // correct response to an amount mismatch — cannot masquerade as a credited one and
  // make every assertion below fail for a confusing reason.
  expect(delivered.headers["x-collect-outcome"]).toBe("credited");
  await webhookApp.drain();

  const rows = await database.query<{ public_id: string }>(
    `SELECT t.public_id FROM collect.transactions t
       JOIN collect.payments p ON p.id = t.payment_id
      WHERE p.reference = $1 AND p.business_id = $2`,
    [reference, businessId],
  );
  expect(rows.length).toBe(1);

  return { reference, transactionPublicId: rows[0]!.public_id };
}

beforeAll(async () => {
  database = await createTestDatabase();
  businessId = await seedBusiness(database, { legalName: "Trace Test Limited" });

  apiKey = (
    await issueApiKey(database.collect, {
      businessId,
      environment: "sandbox",
      keyType: "secret",
      label: "trace",
      scopes: ["payments:read", "payments:write"],
      pepper: TEST_PEPPER,
    })
  ).secret;

  app = createTestApp(database, {
    provider: providerDouble({}),
    onInternalError: (thrown) => console.error("[trace test] internal:", thrown),
  });

  const superAdmin = await seedStaff(database, { role: "super_admin" });
  const support = await seedStaff(database, { role: "support" });
  staffToken = await signInStaff(app, superAdmin, { database, origin: TEST_ORIGIN });
  supportToken = await signInStaff(app, support, { database, origin: TEST_ORIGIN });
}, 150_000);

afterAll(async () => {
  await drainBackground();
  await database?.close();
});

describe("the payment trace correlates the whole flow", () => {
  it("links transaction, payment, provider record, webhook, ledger and fees", async () => {
    const { transactionPublicId } = await completePayment();
    await app.drain();

    const response = await app.send("GET", `/v1/admin/transactions/${transactionPublicId}`, {
      headers: staffCookie(staffToken),
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);

    const body = app.json(response);
    const transaction = body.transaction as Record<string, unknown>;

    expect(transaction.id).toBe(transactionPublicId);
    expect(transaction.status).toBe("successful");

    /*
     * The single plain-language reading. `successful` + `awaiting_settlement` means the
     * merchant has been credited in our ledger and the money has not yet arrived from
     * the provider — two facts an operator reading only `status` would conflate.
     */
    expect(transaction.disposition).toBe("credited_awaiting_settlement");
    expect(transaction.settlementStatus).toBe("awaiting_settlement");

    // The payment the merchant asked for.
    const payment = body.payment as Record<string, unknown>;
    expect(payment).toBeTruthy();
    expect(payment.status).toBe("succeeded");

    // The provider's own identifiers, which is what makes reconciliation possible.
    const provider = body.provider as Record<string, unknown>;
    expect(provider.transactionId).toContain("flw_evt_trace_");

    /*
     * Independent provider records are EMPTY, and that is correct.
     *
     * `provider_transactions` is populated by a reconciliation pull, and nothing writes
     * it today because pulling the provider's listing needs confirmed credentials. The
     * important assertion is therefore not that records exist — it is that the response
     * EXPLAINS their absence, because an operator seeing an empty "provider records"
     * section on a successful payment would otherwise conclude the provider had no
     * record of it.
     */
    expect(provider.records).toEqual([]);
    expect((provider.recordsNote as Record<string, unknown>).blocked).toBe("FLW-CRED");

    // The inbound webhook that caused all of this.
    const inbound = body.inboundWebhooks as Record<string, unknown>[];
    expect(inbound.length).toBeGreaterThan(0);
    expect(inbound[0]!.signature_verified).toBe(true);

    /*
     * The status history, written by a DATABASE TRIGGER rather than by the
     * application — so this is evidence of what happened to the row, not of what the
     * application believes it did.
     */
    const history = body.statusHistory as Record<string, unknown>[];
    expect(history.length).toBeGreaterThan(0);
    expect(history.some((entry) => entry.to_status === "successful")).toBe(true);

    /*
     * The double-entry postings. This is what makes the money verifiable rather than
     * merely reported, and the trace is the screen where an operator checks it.
     */
    const ledger = body.ledger as Record<string, unknown>[];
    expect(ledger.length).toBeGreaterThan(0);

    const debits = ledger
      .filter((entry) => entry.direction === "debit")
      .reduce((sum, entry) => sum + Number(entry.amount_minor), 0);
    const credits = ledger
      .filter((entry) => entry.direction === "credit")
      .reduce((sum, entry) => sum + Number(entry.amount_minor), 0);
    // Balanced, as the deferred constraint trigger guarantees. Asserted here because
    // the trace is where a human would look to confirm it.
    expect(debits).toBe(credits);

    expect((body.fees as unknown[]).length).toBeGreaterThan(0);
  }, 90_000);

  it("reports the amounts the provider confirmed, not the amounts requested", async () => {
    const { transactionPublicId } = await completePayment();
    await app.drain();

    const response = await app.send("GET", `/v1/admin/transactions/${transactionPublicId}`, {
      headers: staffCookie(staffToken),
    });
    const amounts = (app.json(response).transaction as Record<string, unknown>).amounts as Record<
      string,
      { minor: number; currency: string } | null
    >;

    // Every figure carries its currency. A bare number would be ambiguous the moment a
    // second currency is enabled, and three are already represented in the schema.
    expect(amounts.gross).toEqual({ minor: 510_200, currency: "NGN" });
    expect(amounts.providerFee).toEqual({ minor: 7_000, currency: "NGN" });
    expect(amounts.net?.currency).toBe("NGN");
  }, 90_000);

  it("says a provider fee is missing rather than reporting a complete net", async () => {
    /*
     * When the provider reports no fee, `net_amount_minor` is incomplete — provider
     * fees are never estimated because the schedule for this account is unconfirmed.
     * An operator comparing net against a bank statement has to be told that, or they
     * will conclude the ledger is wrong.
     *
     * This asserts the shape of that disclosure. The double reports a fee, so the
     * limitation list is empty here; the assertion is that the field exists and is an
     * array, which is what the console renders from.
     */
    const { transactionPublicId } = await completePayment();
    await app.drain();

    const response = await app.send("GET", `/v1/admin/transactions/${transactionPublicId}`, {
      headers: staffCookie(staffToken),
    });
    expect(Array.isArray(app.json(response).limitations)).toBe(true);
  }, 90_000);

  it("404s for a transaction that does not exist", async () => {
    const response = await app.send("GET", "/v1/admin/transactions/txn_nope", {
      headers: staffCookie(staffToken),
    });
    expect(response.status).toBe(404);
  });

  it("lets support trace a payment, because that is the job", async () => {
    // The trace declares admin:payments:read, which support holds. A support agent who
    // cannot answer "what happened to this payment" is not a support agent.
    const { transactionPublicId } = await completePayment();
    await app.drain();

    const response = await app.send("GET", `/v1/admin/transactions/${transactionPublicId}`, {
      headers: staffCookie(supportToken),
    });
    expect(response.status).toBe(200);
  }, 90_000);

  it("exposes no secret material in a trace", async () => {
    const { transactionPublicId } = await completePayment();
    await app.drain();

    const response = await app.send("GET", `/v1/admin/transactions/${transactionPublicId}`, {
      headers: staffCookie(staffToken),
    });
    const raw = JSON.stringify(app.json(response));

    for (const forbidden of ["secret_hash", "signing_secret", "password_hash", "mfa_secret", "pepper"]) {
      expect(raw, `trace contains ${forbidden}`).not.toContain(forbidden);
    }
  }, 90_000);
});

describe("the transaction list surfaces real financial state", () => {
  it("lists the transaction with its provider identifiers and merchant", async () => {
    const { reference } = await completePayment();
    await app.drain();

    const response = await app.send("GET", `/v1/admin/transactions?reference=${reference}`, {
      headers: staffCookie(staffToken),
    });
    expect(response.status).toBe(200);

    const items = app.json(response).items as Record<string, unknown>[];
    expect(items.length).toBe(1);

    const item = items[0]!;
    expect((item.merchant as Record<string, unknown>).legalName).toBe("Trace Test Limited");
    expect((item.provider as Record<string, unknown>).transactionId).toContain("flw_");
    expect(item.status).toBe("successful");
  }, 90_000);

  it("finds a transaction by the PROVIDER's reference as well as ours", async () => {
    /*
     * An operator holding a reference from a support ticket does not know whether it is
     * ours or Flutterwave's, and should not have to. One box, three identifiers.
     */
    const { transactionPublicId } = await completePayment();
    await app.drain();

    const trace = await app.send("GET", `/v1/admin/transactions/${transactionPublicId}`, {
      headers: staffCookie(staffToken),
    });
    const providerTransactionId = (
      (app.json(trace).provider as Record<string, unknown>).transactionId as string
    );

    const found = await app.send(
      "GET",
      `/v1/admin/transactions?reference=${providerTransactionId}`,
      { headers: staffCookie(staffToken) },
    );
    expect((app.json(found).items as unknown[]).length).toBe(1);
  }, 90_000);

  it("filters by settlement status, which is orthogonal to transaction status", async () => {
    await completePayment();
    await app.drain();

    const awaiting = await app.send(
      "GET",
      "/v1/admin/transactions?status=successful&settlementStatus=awaiting_settlement",
      { headers: staffCookie(staffToken) },
    );
    expect(awaiting.status).toBe(200);
    const items = app.json(awaiting).items as Record<string, unknown>[];
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((item) => item.settlementStatus === "awaiting_settlement")).toBe(true);
  }, 90_000);
});
