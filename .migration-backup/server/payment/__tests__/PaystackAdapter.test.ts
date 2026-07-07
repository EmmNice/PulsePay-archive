/**
 * PaystackAdapter Tests
 *
 * Uses fetch mocking to test the adapter without hitting the real Paystack API.
 * Covers: card payment init, verify, NIN verification, test-mode, error classification.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { PaystackAdapter } from "../adapters/PaystackAdapter.js";
import {
  AuthenticationError,
  ValidationError,
  ProviderUnavailableError,
  PaymentFailedError,
  UnsupportedOperationError,
  TimeoutError,
} from "../types/errors.js";

// ── Fetch mock ─────────────────────────────────────────────────────────────────

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

function mockPaystackSuccess(data: unknown) {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ status: true, message: "OK", data }),
  });
}

function mockPaystackError(status: number, message: string) {
  mockFetch.mockResolvedValueOnce({
    ok: false,
    status,
    text: async () => JSON.stringify({ status: false, message }),
  });
}

const adapter = new PaystackAdapter();

// Set env so the adapter attempts real mode calls
beforeEach(() => {
  process.env.PAYSTACK_SECRET_KEY = "sk_test_abc123";
  process.env.PAYSTACK_PUBLIC_KEY = "pk_test_abc123";
  process.env.PAYSTACK_BASE_URL = "https://api.paystack.co";
  vi.clearAllMocks();
});

afterEach(() => {
  delete process.env.PAYSTACK_SECRET_KEY;
  delete process.env.PAYSTACK_PUBLIC_KEY;
});

// ── initializeCardPayment ──────────────────────────────────────────────────────

describe("PaystackAdapter.initializeCardPayment", () => {
  it("returns CardPaymentInitDTO with authorizationUrl on success", async () => {
    mockPaystackSuccess({
      authorization_url: "https://checkout.paystack.com/test123",
      access_code: "access123",
      reference: "PP-CARD-001",
    });

    const result = await adapter.initializeCardPayment({
      email: "jane@example.com",
      amountNgn: 5000,
      reference: "PP-CARD-001",
      callbackUrl: "https://pulsepay.ng/api/paystack/callback",
    });

    expect(result.authorizationUrl).toBe("https://checkout.paystack.com/test123");
    expect(result.reference).toBe("PP-CARD-001");
    expect(result.testMode).toBe(false);
    expect(result.amount).toBe(5000);

    // Verify fetch was called with kobo conversion (5000 NGN → 500000 kobo)
    const [, fetchOpts] = mockFetch.mock.calls[0];
    const body = JSON.parse(fetchOpts.body);
    expect(body.amount).toBe(500000);
    expect(body.email).toBe("jane@example.com");
  });

  it("returns test mode result when PAYSTACK_SECRET_KEY is absent and ALLOW_TEST_MODE=true", async () => {
    delete process.env.PAYSTACK_SECRET_KEY;
    process.env.ALLOW_TEST_MODE = "true";

    const result = await adapter.initializeCardPayment({
      email: "jane@example.com",
      amountNgn: 5000,
      reference: "PP-CARD-TEST-001",
      callbackUrl: "https://pulsepay.ng/api/paystack/callback",
    });

    expect(result.testMode).toBe(true);
    expect(result.reference).toBe("PP-CARD-TEST-001");
    expect(mockFetch).not.toHaveBeenCalled(); // no real network call in test mode

    delete process.env.ALLOW_TEST_MODE;
  });

  it("throws ProviderUnavailableError when not configured and test mode is off", async () => {
    delete process.env.PAYSTACK_SECRET_KEY;
    process.env.ALLOW_TEST_MODE = "false";

    await expect(
      adapter.initializeCardPayment({
        email: "jane@example.com",
        amountNgn: 5000,
        reference: "PP-CARD-001",
        callbackUrl: "https://pulsepay.ng/api/paystack/callback",
      }),
    ).rejects.toThrow(ProviderUnavailableError);

    delete process.env.ALLOW_TEST_MODE;
  });

  it("throws ValidationError on 400 from Paystack", async () => {
    mockPaystackError(400, "Email is not valid");

    await expect(
      adapter.initializeCardPayment({
        email: "not-an-email",
        amountNgn: 5000,
        reference: "PP-CARD-001",
        callbackUrl: "https://pulsepay.ng/api/paystack/callback",
      }),
    ).rejects.toThrow(ValidationError);
  });

  it("throws AuthenticationError on 401 from Paystack", async () => {
    mockPaystackError(401, "Invalid key");

    await expect(
      adapter.initializeCardPayment({
        email: "jane@example.com",
        amountNgn: 5000,
        reference: "PP-CARD-001",
        callbackUrl: "https://pulsepay.ng/api/paystack/callback",
      }),
    ).rejects.toThrow(AuthenticationError);
  });

  it("throws ProviderUnavailableError on 500 from Paystack", async () => {
    mockPaystackError(500, "Internal server error");

    await expect(
      adapter.initializeCardPayment({
        email: "jane@example.com",
        amountNgn: 5000,
        reference: "PP-CARD-001",
        callbackUrl: "https://pulsepay.ng/api/paystack/callback",
      }),
    ).rejects.toThrow(ProviderUnavailableError);
  });
});

// ── verifyCardPayment ──────────────────────────────────────────────────────────

describe("PaystackAdapter.verifyCardPayment", () => {
  it("returns CardPaymentVerifyDTO on successful payment", async () => {
    mockPaystackSuccess({
      status: "success",
      amount: 500000, // kobo
      currency: "NGN",
      reference: "PP-CARD-001",
      customer: { email: "jane@example.com" },
      metadata: { userId: "user-001" },
      channel: "card",
    });

    const result = await adapter.verifyCardPayment("PP-CARD-001");

    expect(result.status).toBe("success");
    expect(result.amount).toBe(5000); // kobo → NGN
    expect(result.currency).toBe("NGN");
    expect(result.email).toBe("jane@example.com");
    expect(result.channel).toBe("card");
  });

  it("throws PaymentFailedError when Paystack status is not 'success'", async () => {
    mockPaystackSuccess({
      status: "abandoned",
      amount: 500000,
      currency: "NGN",
      reference: "PP-CARD-ABANDONED",
      customer: { email: "jane@example.com" },
    });

    await expect(adapter.verifyCardPayment("PP-CARD-ABANDONED")).rejects.toThrow(PaymentFailedError);
  });

  it("uses GET /transaction/verify/:reference endpoint", async () => {
    mockPaystackSuccess({
      status: "success",
      amount: 100000,
      currency: "NGN",
      reference: "MY-REF",
      customer: { email: "x@x.com" },
    });

    await adapter.verifyCardPayment("MY-REF");

    const [url] = mockFetch.mock.calls[0];
    expect(url).toContain("/transaction/verify/MY-REF");
    expect(url).not.toContain("undefined");
  });
});

// ── verifyNin ────────────────────────────────────────────────────────────────

describe("PaystackAdapter.verifyNin", () => {
  it("returns verified=true on successful NIN check", async () => {
    mockPaystackSuccess({ status: "success" });

    const result = await adapter.verifyNin("12345678901");
    expect(result.verified).toBe(true);
    expect(result.message).toContain("verified");
  });

  it("returns verified=false (not throw) when Paystack returns non-success status", async () => {
    // Paystack returns 200 OK but with a failed status
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ status: false, message: "NIN does not match records" }),
    });

    const result = await adapter.verifyNin("00000000000");
    expect(result.verified).toBe(false);
    expect(result.message).toContain("NIN");
  });

  it("returns dev-mode auto-approve when secret key is missing", async () => {
    delete process.env.PAYSTACK_SECRET_KEY;

    const result = await adapter.verifyNin("12345678901");
    expect(result.verified).toBe(true);
    expect(result.message).toContain("dev mode");
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

// ── Unsupported operations ────────────────────────────────────────────────────

describe("PaystackAdapter — unsupported operations", () => {
  const unsupportedMethods = [
    ["createVirtualAccount", {}],
    ["verifyBvn", {}],
    ["getBanks"],
    ["verifyBankAccount", "0123", "058"],
    ["disburseFunds", {}],
    ["getDisbursementStatus", "ref"],
    ["verifyTransaction", "trx"],
    ["createVirtualCard", {}],
    ["freezeVirtualCard", "card-001"],
    ["createCustomer", {}],
    ["listMerchantTokens", "card-001"],
    ["processWebhook", {}, "sig"],
  ] as const;

  for (const [method, ...args] of unsupportedMethods) {
    it(`throws UnsupportedOperationError for ${method}`, async () => {
      await expect((adapter as any)[method](...args)).rejects.toThrow(UnsupportedOperationError);
    });
  }
});

// ── Health check ──────────────────────────────────────────────────────────────

describe("PaystackAdapter.checkProviderHealth", () => {
  it("returns healthy=true when the probe request succeeds", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ status: true, data: [{ name: "GTBank", code: "058" }] }),
    });

    const result = await adapter.checkProviderHealth();
    expect(result.healthy).toBe(true);
    expect(result.provider).toBe("paystack");
  });

  it("returns healthy=false when fetch throws", async () => {
    mockFetch.mockRejectedValueOnce(new Error("ECONNREFUSED"));

    const result = await adapter.checkProviderHealth();
    expect(result.healthy).toBe(false);
    expect(result.message).toContain("ECONNREFUSED");
  });

  it("returns healthy=false when Paystack is not configured", async () => {
    delete process.env.PAYSTACK_SECRET_KEY;
    const result = await adapter.checkProviderHealth();
    expect(result.healthy).toBe(false);
    expect(result.message).toContain("not configured");
  });
});
