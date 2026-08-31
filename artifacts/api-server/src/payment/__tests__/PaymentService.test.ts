/**
 * PaymentService Tests
 *
 * Covers:
 *   - Correct routing (each operation goes to the right provider)
 *   - Retry behaviour on retryable errors
 *   - Immediate bail on non-retryable errors
 *   - Health check aggregation
 *   - Factory override pattern for test isolation
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { PaymentService } from "../PaymentService.js";
import { PaymentProviderFactory } from "../PaymentProviderFactory.js";
import { MockPaymentProvider } from "./mocks/MockPaymentProvider.js";
import {
  ProviderUnavailableError,
  ValidationError,
  DuplicateTransactionError,
  UnsupportedOperationError,
} from "../types/errors.js";
import {
  fixture_virtualAccount,
  fixture_bvnVerification,
  fixture_ninVerified,
  fixture_banks,
  fixture_bankAccount,
  fixture_disbursement,
  fixture_transactionStatus,
  fixture_cardPaymentInit,
  fixture_cardPaymentVerify,
  fixture_usdVirtualCard,
  fixture_frozenCard,
  fixture_activeCard,
  fixture_customer,
  fixture_merchantTokens,
  fixture_healthHealthy,
  fixture_healthUnhealthy,
} from "./fixtures.js";

// ── Test setup ────────────────────────────────────────────────────────────────

let psbMock: MockPaymentProvider;
let flwMock: MockPaymentProvider;
let allaweeMock: MockPaymentProvider;

beforeEach(() => {
  psbMock = new MockPaymentProvider("psb");
  flwMock = new MockPaymentProvider("flutterwave");
  allaweeMock = new MockPaymentProvider("allawee");

  PaymentProviderFactory.override("psb", psbMock);
  PaymentProviderFactory.override("flutterwave", flwMock);
  PaymentProviderFactory.override("allawee", allaweeMock);
});

afterEach(() => {
  PaymentProviderFactory.reset();
});

// ── Virtual Account Routing (→ 9PSB) ────────────────────────────────────────

describe("PaymentService.createVirtualAccount", () => {
  it("routes to 9PSB and returns a VirtualAccountDTO", async () => {
    psbMock.setResponse("createVirtualAccount", fixture_virtualAccount);
    const result = await PaymentService.createVirtualAccount({
      accountReference: "PP-USER-abc123",
      accountName: "PP / Jane Doe",
      customerEmail: "jane@example.com",
      customerName: "Jane Doe",
    });
    expect(result).toEqual(fixture_virtualAccount);
    expect(psbMock.calls("createVirtualAccount")).toHaveLength(1);
    expect(flwMock.calls("createVirtualAccount")).toHaveLength(0);
    expect(allaweeMock.calls("createVirtualAccount")).toHaveLength(0);
  });

  it("retries on ProviderUnavailableError and eventually succeeds", async () => {
    let callCount = 0;
    psbMock.setResponse("createVirtualAccount", undefined);

    // First two calls fail, third succeeds
    const originalHandle = (psbMock as any).handle.bind(psbMock);
    vi.spyOn(psbMock as any, "handle").mockImplementation(
      async (method: string, args: unknown[]) => {
        if (method === "createVirtualAccount" && callCount++ < 2) {
          throw new ProviderUnavailableError("psb", "upstream 503");
        }
        return fixture_virtualAccount;
      },
    );

    const result = await PaymentService.createVirtualAccount({
      accountReference: "PP-USER-abc123",
      accountName: "PP / Jane Doe",
      customerEmail: "jane@example.com",
      customerName: "Jane Doe",
    });

    expect(result).toEqual(fixture_virtualAccount);
    expect(callCount).toBe(3);
  }, 15_000); // extended timeout for retry backoff

  it("does NOT retry on ValidationError — bails immediately", async () => {
    let callCount = 0;
    vi.spyOn(psbMock as any, "handle").mockImplementation(async () => {
      callCount++;
      throw new ValidationError("psb", "Invalid account reference");
    });

    await expect(
      PaymentService.createVirtualAccount({
        accountReference: "",
        accountName: "",
        customerEmail: "",
        customerName: "",
      }),
    ).rejects.toThrow(ValidationError);

    expect(callCount).toBe(1); // no retries
  });
});

// ── BVN Routing (→ 9PSB) ───────────────────────────────────────────────────

describe("PaymentService.verifyBvn", () => {
  it("routes to 9PSB and returns BvnVerificationDTO", async () => {
    psbMock.setResponse("verifyBvn", fixture_bvnVerification);
    const result = await PaymentService.verifyBvn({
      bvn: "12345678901",
      name: "Jane Doe",
      dateOfBirth: "1990-01-15",
      mobileNo: "08031234567",
    });
    expect(result.isMatch).toBe(true);
    expect(result.matchStatus).toBe("FULL_MATCH");
    // BVN must be masked — never the full 11 digits
    expect(result.bvn).not.toBe("12345678901");
    expect(result.bvn).toMatch(/^\*+\d{4}$/);
  });
});

// ── NIN Routing (→ 9PSB) ──────────────────────────────────────────────────────
// NIN moved from Paystack to 9PSB's identity API when Paystack was removed.
// Flutterwave must NEVER receive identity traffic — its authorized scope is
// card funding and bills only.

describe("PaymentService.verifyNin", () => {
  it("routes to 9PSB, not Flutterwave or Allawee", async () => {
    psbMock.setResponse("verifyNin", fixture_ninVerified);
    const result = await PaymentService.verifyNin("12345678901", { phoneNo: "08030000000" });
    expect(result.verified).toBe(true);
    expect(psbMock.calls("verifyNin")).toHaveLength(1);
    expect(flwMock.calls("verifyNin")).toHaveLength(0);
    expect(allaweeMock.calls("verifyNin")).toHaveLength(0);
  });
});

// ── Banks (→ 9PSB) ─────────────────────────────────────────────────────────

describe("PaymentService.getBanks", () => {
  it("routes to 9PSB and returns a BankDTO array", async () => {
    psbMock.setResponse("getBanks", fixture_banks);
    const result = await PaymentService.getBanks();
    expect(result).toHaveLength(3);
    expect(result[0]).toMatchObject({ name: expect.any(String), code: expect.any(String) });
  });
});

describe("PaymentService.verifyBankAccount", () => {
  it("routes to 9PSB and returns BankAccountDTO", async () => {
    psbMock.setResponse("verifyBankAccount", fixture_bankAccount);
    const result = await PaymentService.verifyBankAccount("0123456789", "058");
    expect(result.accountName).toBe("JOHN A DOE");
  });
});

// ── Disbursements (→ 9PSB) ─────────────────────────────────────────────────

describe("PaymentService.disburseFunds", () => {
  it("routes to 9PSB and returns DisbursementDTO", async () => {
    psbMock.setResponse("disburseFunds", fixture_disbursement);
    const result = await PaymentService.disburseFunds({
      amount: 50000,
      reference: "PP-WD-001",
      narration: "Test withdrawal",
      destinationBankCode: "058",
      destinationAccountNumber: "0123456789",
      sourceAccountNumber: "9900000001",
    });
    expect(result.status).toBe("SUCCESS");
    expect(result.amount).toBe(50000);
  });

  it("does NOT retry DuplicateTransactionError", async () => {
    let callCount = 0;
    vi.spyOn(psbMock as any, "handle").mockImplementation(async () => {
      callCount++;
      throw new DuplicateTransactionError("psb", "Reference already used");
    });

    await expect(
      PaymentService.disburseFunds({
        amount: 50000,
        reference: "PP-WD-DUPLICATE",
        narration: "Duplicate test",
        destinationBankCode: "058",
        destinationAccountNumber: "0123456789",
        sourceAccountNumber: "9900000001",
      }),
    ).rejects.toThrow(DuplicateTransactionError);

    expect(callCount).toBe(1);
  });
});

// ── Transaction Verification (→ 9PSB) ──────────────────────────────────────

describe("PaymentService.verifyTransaction", () => {
  it("routes to 9PSB and returns TransactionStatusDTO", async () => {
    psbMock.setResponse("verifyTransaction", fixture_transactionStatus);
    const result = await PaymentService.verifyTransaction("PP-XFER-1001");
    // 9PSB reports a settled transfer as SUCCESS (responseCode "00"); the
    // fixture already used that vocabulary while this assertion still expected
    // Monnify's "PAID" from before the provider swap.
    expect(result.status).toBe("SUCCESS");
    expect(result.amount).toBe(10000);
  });
});

// ── Card Payments (→ Flutterwave) ────────────────────────────────────────────────

describe("PaymentService.initializeCardPayment", () => {
  it("routes to Flutterwave and returns CardPaymentInitDTO", async () => {
    flwMock.setResponse("initializeCardPayment", fixture_cardPaymentInit);
    const result = await PaymentService.initializeCardPayment({
      email: "jane@example.com",
      amountNgn: 5000,
      reference: "PP-CARD-001",
      callbackUrl: "https://pulsepay.ng/api/flutterwave/callback",
    });
    expect(result.testMode).toBe(false);
    expect(result.authorizationUrl).toBeDefined();
    expect(flwMock.calls("initializeCardPayment")).toHaveLength(1);
  });
});

describe("PaymentService.verifyCardPayment", () => {
  it("routes to Flutterwave and returns CardPaymentVerifyDTO", async () => {
    flwMock.setResponse("verifyCardPayment", fixture_cardPaymentVerify);
    const result = await PaymentService.verifyCardPayment("PP-CARD-001");
    expect(result.status).toBe("success");
    expect(result.amount).toBe(5000);
    expect(flwMock.calls("verifyCardPayment")).toHaveLength(1);
    expect(psbMock.calls("verifyCardPayment")).toHaveLength(0);
  });
});

// ── Virtual Cards (→ Allawee) ─────────────────────────────────────────────────

describe("PaymentService.createVirtualCard", () => {
  it("routes to Allawee and returns VirtualCardDTO", async () => {
    allaweeMock.setResponse("createVirtualCard", fixture_usdVirtualCard);
    const result = await PaymentService.createVirtualCard({
      userId: "user-001",
      currency: "USD",
      nameOnCard: "JANE DOE",
    });
    expect(result.currency).toBe("USD");
    expect(allaweeMock.calls("createVirtualCard")).toHaveLength(1);
    expect(psbMock.calls("createVirtualCard")).toHaveLength(0);
    expect(flwMock.calls("createVirtualCard")).toHaveLength(0);
  });
});

describe("PaymentService.freezeVirtualCard", () => {
  it("routes to Allawee", async () => {
    allaweeMock.setResponse("freezeVirtualCard", fixture_frozenCard);
    const result = await PaymentService.freezeVirtualCard("allawee-card-uuid-001");
    expect(result.status).toBe("frozen");
  });
});

describe("PaymentService.unfreezeVirtualCard", () => {
  it("routes to Allawee", async () => {
    allaweeMock.setResponse("unfreezeVirtualCard", fixture_activeCard);
    const result = await PaymentService.unfreezeVirtualCard("allawee-card-uuid-001");
    expect(result.status).toBe("active");
  });
});

// ── Customer Management (→ Allawee) ───────────────────────────────────────────

describe("PaymentService.createCustomer", () => {
  it("routes to Allawee and returns CustomerDTO", async () => {
    allaweeMock.setResponse("createCustomer", fixture_customer);
    const result = await PaymentService.createCustomer({
      firstName: "Jane",
      lastName: "Doe",
      email: "jane@example.com",
      bvn: "12345678901",
      dateOfBirth: "1990-01-15",
      phone: "08031234567",
    });
    expect(result.status).toBe("APPROVED");
    expect(result.email).toBe("jane@example.com");
  });
});

// ── Merchant Tokens (→ Allawee) ───────────────────────────────────────────────

describe("PaymentService.listMerchantTokens", () => {
  it("routes to Allawee", async () => {
    allaweeMock.setResponse("listMerchantTokens", fixture_merchantTokens);
    const result = await PaymentService.listMerchantTokens("allawee-card-uuid-001");
    expect(result).toHaveLength(1);
    expect(result[0].merchantName).toBe("Netflix");
  });
});

// ── Health Checks ─────────────────────────────────────────────────────────────

describe("PaymentService.checkAllProviders", () => {
  it("aggregates health from all registered providers", async () => {
    psbMock.setResponse("checkProviderHealth", { ...fixture_healthHealthy, provider: "psb" });
    flwMock.setResponse("checkProviderHealth", { ...fixture_healthHealthy, provider: "flutterwave" });
    allaweeMock.setResponse("checkProviderHealth", { ...fixture_healthUnhealthy, provider: "allawee" });

    const results = await PaymentService.checkAllProviders();
    // psb, flutterwave, allawee, swerv. Swerv joined the registry as the USD card
    // issuer; it is not mocked here, so it reports itself unconfigured rather than
    // being absent — which is the correct health answer for a provider with no
    // credentials set.
    expect(results).toHaveLength(4);

    const psbHealth = results.find((r) => r.provider === "psb");
    const allaweeHealth = results.find((r) => r.provider === "allawee");
    expect(psbHealth?.healthy).toBe(true);
    expect(allaweeHealth?.healthy).toBe(false);
  });

  it("returns unhealthy entry for a provider that throws during health check", async () => {
    psbMock.setError("checkProviderHealth", new Error("Connection refused"));
    flwMock.setResponse("checkProviderHealth", { ...fixture_healthHealthy, provider: "flutterwave" });
    allaweeMock.setResponse("checkProviderHealth", { ...fixture_healthHealthy, provider: "allawee" });

    // Should not throw — each failure is caught and returned as unhealthy
    const results = await PaymentService.checkAllProviders();
    const psbHealth = results.find((r) => r.provider === "psb");
    expect(psbHealth?.healthy).toBe(false);
    expect(psbHealth?.message).toContain("Connection refused");
  });
});

// ── Provider isolation ────────────────────────────────────────────────────────

describe("Cross-provider isolation", () => {
  it("9PSB operations never touch Flutterwave or Allawee adapters", async () => {
    psbMock.setResponse("getBanks", fixture_banks);
    psbMock.setResponse("verifyBankAccount", fixture_bankAccount);
    psbMock.setResponse("verifyTransaction", fixture_transactionStatus);

    await PaymentService.getBanks();
    await PaymentService.verifyBankAccount("0123456789", "058");
    await PaymentService.verifyTransaction("PP-XFER-1001");

    expect(flwMock.calls("getBanks")).toHaveLength(0);
    expect(allaweeMock.calls("getBanks")).toHaveLength(0);
    expect(flwMock.calls("verifyBankAccount")).toHaveLength(0);
    expect(allaweeMock.calls("verifyBankAccount")).toHaveLength(0);
  });

  it("Allawee operations never touch 9PSB or Flutterwave adapters", async () => {
    allaweeMock.setResponse("createVirtualCard", fixture_usdVirtualCard);
    allaweeMock.setResponse("createCustomer", fixture_customer);
    allaweeMock.setResponse("listMerchantTokens", fixture_merchantTokens);

    await PaymentService.createVirtualCard({ userId: "u1", currency: "USD", nameOnCard: "JANE" });
    await PaymentService.createCustomer({
      firstName: "Jane", lastName: "Doe", email: "j@e.com",
      bvn: "12345678901", dateOfBirth: "1990-01-15", phone: "08031234567",
    });
    await PaymentService.listMerchantTokens("card-001");

    expect(psbMock.calls("createVirtualCard")).toHaveLength(0);
    expect(flwMock.calls("createVirtualCard")).toHaveLength(0);
  });
});
