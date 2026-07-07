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

let monnifyMock: MockPaymentProvider;
let paystackMock: MockPaymentProvider;
let allaweeMock: MockPaymentProvider;

beforeEach(() => {
  monnifyMock = new MockPaymentProvider("monnify");
  paystackMock = new MockPaymentProvider("paystack");
  allaweeMock = new MockPaymentProvider("allawee");

  PaymentProviderFactory.override("monnify", monnifyMock);
  PaymentProviderFactory.override("paystack", paystackMock);
  PaymentProviderFactory.override("allawee", allaweeMock);
});

afterEach(() => {
  PaymentProviderFactory.reset();
});

// ── Virtual Account Routing (→ Monnify) ────────────────────────────────────────

describe("PaymentService.createVirtualAccount", () => {
  it("routes to Monnify and returns a VirtualAccountDTO", async () => {
    monnifyMock.setResponse("createVirtualAccount", fixture_virtualAccount);
    const result = await PaymentService.createVirtualAccount({
      accountReference: "PP-USER-abc123",
      accountName: "PP / Jane Doe",
      customerEmail: "jane@example.com",
      customerName: "Jane Doe",
    });
    expect(result).toEqual(fixture_virtualAccount);
    expect(monnifyMock.calls("createVirtualAccount")).toHaveLength(1);
    expect(paystackMock.calls("createVirtualAccount")).toHaveLength(0);
    expect(allaweeMock.calls("createVirtualAccount")).toHaveLength(0);
  });

  it("retries on ProviderUnavailableError and eventually succeeds", async () => {
    let callCount = 0;
    monnifyMock.setResponse("createVirtualAccount", undefined);

    // First two calls fail, third succeeds
    const originalHandle = (monnifyMock as any).handle.bind(monnifyMock);
    vi.spyOn(monnifyMock as any, "handle").mockImplementation(
      async (method: string, args: unknown[]) => {
        if (method === "createVirtualAccount" && callCount++ < 2) {
          throw new ProviderUnavailableError("monnify", "upstream 503");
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
    vi.spyOn(monnifyMock as any, "handle").mockImplementation(async () => {
      callCount++;
      throw new ValidationError("monnify", "Invalid account reference");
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

// ── BVN Routing (→ Monnify) ───────────────────────────────────────────────────

describe("PaymentService.verifyBvn", () => {
  it("routes to Monnify and returns BvnVerificationDTO", async () => {
    monnifyMock.setResponse("verifyBvn", fixture_bvnVerification);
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

// ── NIN Routing (→ Paystack) ───────────────────────────────────────────────────

describe("PaymentService.verifyNin", () => {
  it("routes to Paystack, not Monnify or Allawee", async () => {
    paystackMock.setResponse("verifyNin", fixture_ninVerified);
    const result = await PaymentService.verifyNin("12345678901");
    expect(result.verified).toBe(true);
    expect(paystackMock.calls("verifyNin")).toHaveLength(1);
    expect(monnifyMock.calls("verifyNin")).toHaveLength(0);
    expect(allaweeMock.calls("verifyNin")).toHaveLength(0);
  });
});

// ── Banks (→ Monnify) ─────────────────────────────────────────────────────────

describe("PaymentService.getBanks", () => {
  it("routes to Monnify and returns a BankDTO array", async () => {
    monnifyMock.setResponse("getBanks", fixture_banks);
    const result = await PaymentService.getBanks();
    expect(result).toHaveLength(3);
    expect(result[0]).toMatchObject({ name: expect.any(String), code: expect.any(String) });
  });
});

describe("PaymentService.verifyBankAccount", () => {
  it("routes to Monnify and returns BankAccountDTO", async () => {
    monnifyMock.setResponse("verifyBankAccount", fixture_bankAccount);
    const result = await PaymentService.verifyBankAccount("0123456789", "058");
    expect(result.accountName).toBe("JOHN A DOE");
  });
});

// ── Disbursements (→ Monnify) ─────────────────────────────────────────────────

describe("PaymentService.disburseFunds", () => {
  it("routes to Monnify and returns DisbursementDTO", async () => {
    monnifyMock.setResponse("disburseFunds", fixture_disbursement);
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
    vi.spyOn(monnifyMock as any, "handle").mockImplementation(async () => {
      callCount++;
      throw new DuplicateTransactionError("monnify", "Reference already used");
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

// ── Transaction Verification (→ Monnify) ──────────────────────────────────────

describe("PaymentService.verifyTransaction", () => {
  it("routes to Monnify and returns TransactionStatusDTO", async () => {
    monnifyMock.setResponse("verifyTransaction", fixture_transactionStatus);
    const result = await PaymentService.verifyTransaction("MNFY-TRX-001");
    expect(result.status).toBe("PAID");
    expect(result.amountPaid).toBe(10000);
  });
});

// ── Card Payments (→ Paystack) ────────────────────────────────────────────────

describe("PaymentService.initializeCardPayment", () => {
  it("routes to Paystack and returns CardPaymentInitDTO", async () => {
    paystackMock.setResponse("initializeCardPayment", fixture_cardPaymentInit);
    const result = await PaymentService.initializeCardPayment({
      email: "jane@example.com",
      amountNgn: 5000,
      reference: "PP-CARD-001",
      callbackUrl: "https://pulsepay.ng/api/paystack/callback",
    });
    expect(result.testMode).toBe(false);
    expect(result.authorizationUrl).toBeDefined();
    expect(paystackMock.calls("initializeCardPayment")).toHaveLength(1);
  });
});

describe("PaymentService.verifyCardPayment", () => {
  it("routes to Paystack and returns CardPaymentVerifyDTO", async () => {
    paystackMock.setResponse("verifyCardPayment", fixture_cardPaymentVerify);
    const result = await PaymentService.verifyCardPayment("PP-CARD-001");
    expect(result.status).toBe("success");
    expect(result.amount).toBe(5000);
    expect(paystackMock.calls("verifyCardPayment")).toHaveLength(1);
    expect(monnifyMock.calls("verifyCardPayment")).toHaveLength(0);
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
    expect(monnifyMock.calls("createVirtualCard")).toHaveLength(0);
    expect(paystackMock.calls("createVirtualCard")).toHaveLength(0);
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
    monnifyMock.setResponse("checkProviderHealth", { ...fixture_healthHealthy, provider: "monnify" });
    paystackMock.setResponse("checkProviderHealth", { ...fixture_healthHealthy, provider: "paystack" });
    allaweeMock.setResponse("checkProviderHealth", { ...fixture_healthUnhealthy, provider: "allawee" });

    const results = await PaymentService.checkAllProviders();
    expect(results).toHaveLength(3);

    const monnifyHealth = results.find((r) => r.provider === "monnify");
    const allaweeHealth = results.find((r) => r.provider === "allawee");
    expect(monnifyHealth?.healthy).toBe(true);
    expect(allaweeHealth?.healthy).toBe(false);
  });

  it("returns unhealthy entry for a provider that throws during health check", async () => {
    monnifyMock.setError("checkProviderHealth", new Error("Connection refused"));
    paystackMock.setResponse("checkProviderHealth", { ...fixture_healthHealthy, provider: "paystack" });
    allaweeMock.setResponse("checkProviderHealth", { ...fixture_healthHealthy, provider: "allawee" });

    // Should not throw — each failure is caught and returned as unhealthy
    const results = await PaymentService.checkAllProviders();
    const monnifyHealth = results.find((r) => r.provider === "monnify");
    expect(monnifyHealth?.healthy).toBe(false);
    expect(monnifyHealth?.message).toContain("Connection refused");
  });
});

// ── Provider isolation ────────────────────────────────────────────────────────

describe("Cross-provider isolation", () => {
  it("Monnify operations never touch Paystack or Allawee adapters", async () => {
    monnifyMock.setResponse("getBanks", fixture_banks);
    monnifyMock.setResponse("verifyBankAccount", fixture_bankAccount);
    monnifyMock.setResponse("verifyTransaction", fixture_transactionStatus);

    await PaymentService.getBanks();
    await PaymentService.verifyBankAccount("0123456789", "058");
    await PaymentService.verifyTransaction("MNFY-TRX-001");

    expect(paystackMock.calls("getBanks")).toHaveLength(0);
    expect(allaweeMock.calls("getBanks")).toHaveLength(0);
    expect(paystackMock.calls("verifyBankAccount")).toHaveLength(0);
    expect(allaweeMock.calls("verifyBankAccount")).toHaveLength(0);
  });

  it("Allawee operations never touch Monnify or Paystack adapters", async () => {
    allaweeMock.setResponse("createVirtualCard", fixture_usdVirtualCard);
    allaweeMock.setResponse("createCustomer", fixture_customer);
    allaweeMock.setResponse("listMerchantTokens", fixture_merchantTokens);

    await PaymentService.createVirtualCard({ userId: "u1", currency: "USD", nameOnCard: "JANE" });
    await PaymentService.createCustomer({
      firstName: "Jane", lastName: "Doe", email: "j@e.com",
      bvn: "12345678901", dateOfBirth: "1990-01-15", phone: "08031234567",
    });
    await PaymentService.listMerchantTokens("card-001");

    expect(monnifyMock.calls("createVirtualCard")).toHaveLength(0);
    expect(paystackMock.calls("createVirtualCard")).toHaveLength(0);
  });
});
