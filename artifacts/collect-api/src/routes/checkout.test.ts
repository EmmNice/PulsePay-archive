/**
 * Checkout endpoint tests.
 *
 * The headline is the fee-inclusive amount: a payer must be shown what the provider will
 * match against, not the payment's face value. Everything else here guards the two
 * properties that make a public, unauthenticated endpoint safe — it exposes only what a
 * payer needs, and it cannot change anything.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase, seedBusiness } from "../__tests__/support/database.js";
import { TEST_PEPPER, type TestApp, createTestApp, drainBackground } from "../__tests__/support/http.js";
import { issueApiKey } from "../auth/apiKeys.js";

let database: TestDatabase;
let app: TestApp;
let secretKey: string;
let sequence = 0;

const key = () => `idem-${(sequence += 1)}-${Math.random().toString(36).slice(2, 10)}`;
const reference = () => `REF-${(sequence += 1)}-${Math.random().toString(36).slice(2, 8)}`;

beforeAll(async () => {
  database = await createTestDatabase();
  const businessId = await seedBusiness(database, { legalName: "Acme Stores Ltd" });
  const issued = await issueApiKey(database.collect, {
    businessId,
    environment: "sandbox",
    keyType: "secret",
    label: "Checkout tests",
    scopes: ["payments:read", "payments:write"],
    pepper: TEST_PEPPER,
  });
  secretKey = issued.secret;
  app = createTestApp(database);
}, 60_000);

afterAll(async () => {
  await drainBackground();
  await database?.close();
});

/** Create a payment through the API and return its public id and the created resource. */
async function createPayment(amount = 500_000): Promise<{ id: string; body: Record<string, unknown> }> {
  const response = await app.send("POST", "/v1/payments", {
    apiKey: secretKey,
    idempotencyKey: key(),
    body: {
      reference: reference(),
      amount,
      currency: "NGN",
      description: "Order 4321",
      customer: { email: "payer@example.test" },
    },
  });
  expect(response.status).toBe(201);
  const payment = (app.json(response).payment ?? {}) as Record<string, unknown>;
  return { id: payment.id as string, body: payment };
}

describe("the fee-inclusive transfer amount", () => {
  it("shows the payer amountToTransfer, not the payment amount", async () => {
    /*
     * THE TEST THIS ENDPOINT EXISTS TO PASS.
     *
     * The payment is for ₦5,000 (500000 minor). The provider double quotes the dynamic
     * account fee-inclusive at ₦5,102 (510200 minor), exactly as a real dynamic virtual
     * account does. The payer must be shown ₦5,102 — sending ₦5,000 underpays, and the
     * provider auto-reverses an underpayment, so the merchant sees a failed collection
     * and the payer watches the money leave and come back.
     */
    const { id } = await createPayment(500_000);

    const response = await app.send("GET", `/v1/checkout/${id}`);
    expect(response.status).toBe(200);
    const checkout = (app.json(response).checkout ?? {}) as Record<string, unknown>;
    const transfer = checkout.transfer as Record<string, unknown>;

    // The face value is reported for reference.
    expect(checkout.amount).toBe(500_000);
    // The transfer instruction carries the FEE-INCLUSIVE figure.
    expect(transfer.amountToTransfer).toBe(510_200);
    // And crucially the two are not the same number.
    expect(transfer.amountToTransfer).not.toBe(checkout.amount);
  });

  it("is the amount a payer would actually send, in minor units", async () => {
    // Restating the contract explicitly: no major-unit float anywhere on this surface.
    const { id } = await createPayment(500_000);
    const response = await app.send("GET", `/v1/checkout/${id}`);
    const transfer = (app.json(response).checkout as Record<string, unknown>).transfer as Record<
      string,
      unknown
    >;
    expect(Number.isInteger(transfer.amountToTransfer)).toBe(true);
    expect(transfer.currency).toBe("NGN");
  });
});

describe("what checkout exposes", () => {
  it("names the merchant the payer is paying", async () => {
    const { id } = await createPayment();
    const response = await app.send("GET", `/v1/checkout/${id}`);
    expect((app.json(response).checkout as Record<string, unknown>).merchantName).toBe(
      "Acme Stores Ltd",
    );
  });

  it("gives the payer the account details to send to", async () => {
    const { id } = await createPayment();
    const response = await app.send("GET", `/v1/checkout/${id}`);
    const transfer = (app.json(response).checkout as Record<string, unknown>).transfer as Record<
      string,
      unknown
    >;
    expect(transfer.accountNumber).toMatch(/^\d{10}$/);
    expect(transfer.bankName).toBeTruthy();
  });

  it("does not leak the merchant's internal identifiers", async () => {
    // A payer needs the merchant's name and the account, nothing else. An internal
    // business id or the provider's own references would be a disclosure with no purpose.
    const { id } = await createPayment();
    const response = await app.send("GET", `/v1/checkout/${id}`);
    const serialised = JSON.stringify(response.body);
    expect(serialised).not.toMatch(/businessId|provider_account_ref|providerTransactionId/);
    expect(serialised).not.toMatch(/flutterwave/i);
  });
});

describe("checkout is read-only", () => {
  it("does not change the payment status", async () => {
    /*
     * A payer refreshing the page, or a redirect landing back here, must not nudge the
     * payment forward. `succeeded` comes only from a provider-verified inflow.
     */
    const { id } = await createPayment();
    await app.send("GET", `/v1/checkout/${id}`);
    await app.send("GET", `/v1/checkout/${id}`);

    const row = await database.query<{ status: string }>(
      `SELECT status FROM collect.payments WHERE public_id = $1`,
      [id],
    );
    expect(row[0]!.status).toBe("pending");
  });

  it("only supports GET", async () => {
    const { id } = await createPayment();
    const response = await app.send("POST", `/v1/checkout/${id}`);
    expect(response.status).toBe(405);
  });
});

describe("checkout access", () => {
  it("needs no credential", async () => {
    // The whole point: a payer is not a merchant and holds no key.
    const { id } = await createPayment();
    const response = await app.send("GET", `/v1/checkout/${id}`);
    expect(response.status).toBe(200);
  });

  it("answers 404 for an unknown id without confirming whether it existed", async () => {
    const response = await app.send("GET", "/v1/checkout/pay_doesnotexist");
    expect(response.status).toBe(404);
  });

  it("stops showing account details once the payment is no longer open", async () => {
    /*
     * Account details on a paid checkout invite a second payment for the same order. Once
     * the payment leaves an open state, `transfer` is null.
     */
    const { id } = await createPayment();
    // Drive it terminal directly, with evidence, as the engine would.
    await database.exec("BEGIN");
    await database.exec("SET LOCAL app.transition_evidence = 'expiry_sweep'");
    await database.query(
      `UPDATE collect.payments SET status = 'expired' WHERE public_id = $1`,
      [id],
    );
    await database.exec("COMMIT");

    const response = await app.send("GET", `/v1/checkout/${id}`);
    const checkout = app.json(response).checkout as Record<string, unknown>;
    expect(checkout.status).toBe("expired");
    expect(checkout.transfer).toBeNull();
  });
});
