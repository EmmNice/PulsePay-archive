/**
 * Balance route tests.
 *
 * The balance is derived from the ledger, so these prove the route surfaces that
 * derivation, gates it on a finance permission, and isolates it per tenant.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase, seedBusiness } from "../__tests__/support/database.js";
import { TEST_PEPPER, type TestApp, createTestApp, drainBackground } from "../__tests__/support/http.js";
import { issueApiKey } from "../auth/apiKeys.js";
import { createPaymentStore } from "../payments/store.js";
import type { AttributedPayment } from "../payments/engine.js";
import type { VerifiedCollection } from "../providers/types.js";
import { fromDecimalString } from "../money/index.js";

const ngn = (v: string) => fromDecimalString(v, "NGN");

let database: TestDatabase;
let app: TestApp;
let businessId: number;
let financeKey: string;
let paymentsOnlyKey: string;
let sequence = 0;

beforeAll(async () => {
  database = await createTestDatabase();
  businessId = await seedBusiness(database, { legalName: "Balance Merchant" });
  financeKey = (
    await issueApiKey(database.collect, {
      businessId,
      environment: "sandbox",
      keyType: "secret",
      label: "finance",
      scopes: ["settlements:read", "payments:read"],
      pepper: TEST_PEPPER,
    })
  ).secret;
  paymentsOnlyKey = (
    await issueApiKey(database.collect, {
      businessId,
      environment: "sandbox",
      keyType: "secret",
      label: "ops",
      scopes: ["payments:read", "payments:write"],
      pepper: TEST_PEPPER,
    })
  ).secret;
  app = createTestApp(database);
}, 60_000);

afterAll(async () => {
  await drainBackground();
  await database?.close();
});

/** Credit a payment directly through the store, which posts the ledger group. */
async function creditNgn(gross: string, providerFee: string | null): Promise<void> {
  sequence += 1;
  const tag = `bal${sequence}`;
  const payment = await database.query<{ id: number }>(
    `INSERT INTO collect.payments (public_id, business_id, environment, reference, amount_minor, currency, status)
     VALUES ($1, $2, 'sandbox', $3, 500000, 'NGN', 'pending') RETURNING id`,
    [`pay_${tag}`, businessId, `REF-${tag}`],
  );
  const txn = await database.query<{ id: number }>(
    `INSERT INTO collect.transactions
       (public_id, business_id, environment, payment_id, pulsepay_reference, status, currency,
        gross_amount_minor, provider, meta)
     VALUES ($1, $2, 'sandbox', $3, $4, 'pending', 'NGN', 500000, 'flutterwave', '{}'::jsonb) RETURNING id`,
    [`txn_${tag}`, businessId, payment[0]!.id, `PPC-${tag}`],
  );
  const attributed: AttributedPayment = {
    paymentId: payment[0]!.id,
    paymentPublicId: `pay_${tag}`,
    transactionId: txn[0]!.id,
    businessId,
    environment: "sandbox",
    expectedAmount: ngn(gross),
    amountSource: "payment_amount",
    transactionStatus: "pending",
  };
  const verified: VerifiedCollection = {
    providerTransactionId: `flw_${tag}`,
    reference: `REF-${tag}`,
    providerSessionRef: "S",
    status: "successful",
    amount: ngn(gross),
    amountCharged: ngn(gross),
    providerFee: providerFee === null ? null : ngn(providerFee),
    method: "bank_transfer",
    paidAt: new Date(),
    customerEmail: "p@e.test",
    destinationAccountNumber: "7825036221",
    providerStatusRaw: "successful",
    declineReason: null,
  };
  await createPaymentStore(database.collect).creditCollection({
    attributed,
    verified,
    evidence: "provider_verified",
    discrepancies: [],
  });
}

describe("GET /v1/balance", () => {
  it("reports zero currencies before any collection", async () => {
    // An empty ledger is an empty list, not a fabricated zero in every currency.
    const fresh = await seedBusiness(database, { legalName: "Empty Merchant" });
    const freshKey = (
      await issueApiKey(database.collect, {
        businessId: fresh,
        environment: "sandbox",
        keyType: "secret",
        label: "empty",
        scopes: ["settlements:read"],
        pepper: TEST_PEPPER,
      })
    ).secret;
    const response = await app.send("GET", "/v1/balance", { apiKey: freshKey });
    expect(response.status).toBe(200);
    expect(app.json(response).balances).toEqual([]);
  });

  it("sums credited collections, net of the provider-reported fee", async () => {
    await creditNgn("5000.00", "70.00");
    await creditNgn("3000.00", null);
    const response = await app.send("GET", "/v1/balance", { apiKey: financeKey });
    const balances = app.json(response).balances as { currency: string; available: number }[];
    const ngnBal = balances.find((b) => b.currency === "NGN")!;
    // (5000 − 70) + 3000 = 7930.00 → 793000 minor. No platform fee configured.
    expect(ngnBal.available).toBe(793_000);
  });

  it("requires a finance permission, not merely payments access", async () => {
    // Reading what you are owed is a finance view; a payments-ops key cannot see it.
    const response = await app.send("GET", "/v1/balance", { apiKey: paymentsOnlyKey });
    expect(response.status).toBe(403);
  });

  it("does not reveal another merchant's balance", async () => {
    const other = await seedBusiness(database, { legalName: "Other Balance" });
    const otherKey = (
      await issueApiKey(database.collect, {
        businessId: other,
        environment: "sandbox",
        keyType: "secret",
        label: "other",
        scopes: ["settlements:read"],
        pepper: TEST_PEPPER,
      })
    ).secret;
    const response = await app.send("GET", "/v1/balance", { apiKey: otherKey });
    // Other merchant has no collections, so an empty list — never this merchant's figure.
    expect(app.json(response).balances).toEqual([]);
  });
});
