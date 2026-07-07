/**
 * MonnifyAdapter Tests
 *
 * Tests the adapter in isolation by mocking the underlying monnify.ts functions.
 * Covers: DTO mapping, error classification, unsupported operations, webhook verification.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { MonnifyAdapter } from "../adapters/MonnifyAdapter.js";
import {
  UnsupportedOperationError,
  ProviderUnavailableError,
  ValidationError,
} from "../types/errors.js";

// ── Mock monnify.ts module ─────────────────────────────────────────────────────

vi.mock("../../monnify.js", () => ({
  createVirtualAccount: vi.fn(),
  getVirtualAccount: vi.fn(),
  verifyBvn: vi.fn(),
  getBanks: vi.fn(),
  verifyBankAccount: vi.fn(),
  sendMoney: vi.fn(),
  getDisbursementStatus: vi.fn(),
  queryTransaction: vi.fn(),
}));

import * as monnify from "../../monnify.js";

const adapter = new MonnifyAdapter();

// ── Virtual Account Mapping ────────────────────────────────────────────────────

describe("MonnifyAdapter.createVirtualAccount", () => {
  beforeEach(() => vi.clearAllMocks());

  it("maps Monnify response to VirtualAccountDTO", async () => {
    vi.mocked(monnify.createVirtualAccount).mockResolvedValueOnce({
      accountReference: "PP-USER-abc123",
      accountName: "PP / Jane Doe",
      currencyCode: "NGN",
      contractCode: "CONTRACT-001",
      customerEmail: "jane@example.com",
      customerName: "Jane Doe",
      accounts: [
        { bankCode: "035", bankName: "Wema Bank", accountNumber: "9900000001", accountName: "PP / Jane Doe" },
      ],
    });

    const result = await adapter.createVirtualAccount({
      accountReference: "PP-USER-abc123",
      accountName: "PP / Jane Doe",
      customerEmail: "jane@example.com",
      customerName: "Jane Doe",
    });

    expect(result.accountReference).toBe("PP-USER-abc123");
    expect(result.currency).toBe("NGN");
    expect(result.banks).toHaveLength(1);
    expect(result.banks[0].bankName).toBe("Wema Bank");
  });

  it("classifies provider 503-style error as ProviderUnavailableError", async () => {
    vi.mocked(monnify.createVirtualAccount).mockRejectedValueOnce(
      new Error("Monnify POST /api/v2/bank-transfer/reserved-accounts failed: 503"),
    );

    await expect(
      adapter.createVirtualAccount({
        accountReference: "x",
        accountName: "x",
        customerEmail: "x@x.com",
        customerName: "x",
      }),
    ).rejects.toThrow(ProviderUnavailableError);
  });
});

// ── BVN Mapping & Masking ──────────────────────────────────────────────────────

describe("MonnifyAdapter.verifyBvn", () => {
  beforeEach(() => vi.clearAllMocks());

  it("maps BvnMatchResult to BvnVerificationDTO and masks BVN", async () => {
    vi.mocked(monnify.verifyBvn).mockResolvedValueOnce({
      bvn: "22412345678",
      name: "JANE DOE",
      mobile: "08031234567",
      dateOfBirth: "15-Jan-1990",
      matchStatus: "FULL_MATCH",
    });

    const result = await adapter.verifyBvn({
      bvn: "22412345678",
      name: "Jane Doe",
      dateOfBirth: "1990-01-15",
      mobileNo: "08031234567",
    });

    expect(result.isMatch).toBe(true);
    expect(result.matchStatus).toBe("FULL_MATCH");
    // BVN must be masked
    expect(result.bvn).toBe("****5678");
    expect(result.bvn).not.toBe("22412345678");
  });

  it("sets isMatch=false for NO_MATCH", async () => {
    vi.mocked(monnify.verifyBvn).mockResolvedValueOnce({
      bvn: "22412345678",
      name: "JOHN DOE",
      mobile: "08031234567",
      dateOfBirth: "15-Jan-1990",
      matchStatus: "NO_MATCH",
    });

    const result = await adapter.verifyBvn({
      bvn: "22412345678",
      name: "Jane Doe",
      dateOfBirth: "1990-01-15",
      mobileNo: "08031234567",
    });

    expect(result.isMatch).toBe(false);
    expect(result.matchStatus).toBe("NO_MATCH");
  });
});

// ── Disbursement Mapping ───────────────────────────────────────────────────────

describe("MonnifyAdapter.disburseFunds", () => {
  beforeEach(() => vi.clearAllMocks());

  it("maps DisbursementResult to DisbursementDTO", async () => {
    vi.mocked(monnify.sendMoney).mockResolvedValueOnce({
      transactionReference: "PP-WD-001",
      paymentReference: "MNFY-PAY-001",
      disbursementDescription: "PulsePay withdrawal",
      totalAmount: 50000,
      totalFee: 25,
      createdOn: "2024-01-15T10:30:00.000Z",
      status: "SUCCESS",
    });

    const result = await adapter.disburseFunds({
      amount: 50000,
      reference: "PP-WD-001",
      narration: "PulsePay withdrawal",
      destinationBankCode: "058",
      destinationAccountNumber: "0123456789",
      sourceAccountNumber: "9900000001",
    });

    expect(result.status).toBe("SUCCESS");
    expect(result.amount).toBe(50000);
    expect(result.fee).toBe(25);
    expect(result.currency).toBe("NGN");
    expect(result.destinationBankCode).toBe("058");
  });
});

// ── Transaction Verification ───────────────────────────────────────────────────

describe("MonnifyAdapter.verifyTransaction", () => {
  beforeEach(() => vi.clearAllMocks());

  it("maps MonnifyTransactionStatus to TransactionStatusDTO", async () => {
    vi.mocked(monnify.queryTransaction).mockResolvedValueOnce({
      paymentStatus: "PAID",
      amountPaid: 10000,
      settledAmount: 9965,
      paymentReference: "PP-USER-abc123-MNFY-TRX-001",
      transactionReference: "MNFY-TRX-001",
      product: { reference: "PP-USER-abc123", type: "RESERVED_ACCOUNT" },
    });

    const result = await adapter.verifyTransaction("MNFY-TRX-001");
    expect(result.status).toBe("PAID");
    expect(result.amountPaid).toBe(10000);
    expect(result.settledAmount).toBe(9965);
    expect(result.productReference).toBe("PP-USER-abc123");
  });
});

// ── Unsupported Operations ─────────────────────────────────────────────────────

describe("MonnifyAdapter — unsupported operations", () => {
  const unsupportedMethods = [
    ["verifyNin", "nin123"],
    ["initializeCardPayment", {}],
    ["verifyCardPayment", "ref-001"],
    ["createVirtualCard", {}],
    ["freezeVirtualCard", "card-001"],
    ["createCustomer", {}],
    ["listMerchantTokens", "card-001"],
  ] as const;

  for (const [method, arg] of unsupportedMethods) {
    it(`throws UnsupportedOperationError for ${method}`, async () => {
      await expect((adapter as any)[method](arg)).rejects.toThrow(UnsupportedOperationError);
    });
  }
});

// ── Webhook Verification ───────────────────────────────────────────────────────

describe("MonnifyAdapter.processWebhook", () => {
  it("throws ProviderUnavailableError when signature is invalid", async () => {
    const payload = {
      eventType: "SUCCESSFUL_TRANSACTION",
      eventData: { product: { reference: "PP-USER-abc123" }, amountPaid: "10000" },
    };

    await expect(
      adapter.processWebhook(payload, "invalid-signature-hex-0000"),
    ).rejects.toThrow(ProviderUnavailableError);
  });
});

// ── Health Check ──────────────────────────────────────────────────────────────

describe("MonnifyAdapter.checkProviderHealth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Ensure monnify.enabled = true so health probe fires (not the "not configured" short-circuit)
    process.env.MONNIFY_API_KEY = "test-api-key";
    process.env.MONNIFY_SECRET_KEY = "test-secret-key";
    process.env.MONNIFY_CONTRACT_CODE = "test-contract-code";
  });

  afterEach(() => {
    delete process.env.MONNIFY_API_KEY;
    delete process.env.MONNIFY_SECRET_KEY;
    delete process.env.MONNIFY_CONTRACT_CODE;
  });

  it("returns healthy=true when getBanks succeeds", async () => {
    vi.mocked(monnify.getBanks).mockResolvedValueOnce([
      { name: "Wema Bank", code: "035" },
    ]);

    const result = await adapter.checkProviderHealth();
    expect(result.healthy).toBe(true);
    expect(result.provider).toBe("monnify");
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("returns healthy=false when getBanks throws", async () => {
    vi.mocked(monnify.getBanks).mockRejectedValueOnce(new Error("Connection refused"));

    const result = await adapter.checkProviderHealth();
    expect(result.healthy).toBe(false);
    expect(result.message).toContain("Connection refused");
  });
});
