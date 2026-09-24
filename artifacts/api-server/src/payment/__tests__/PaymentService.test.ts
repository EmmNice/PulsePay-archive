import { readFileSync } from "node:fs";
import { join } from "node:path";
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

let psbMock: MockPaymentProvider;
let flwMock: MockPaymentProvider;
let swervMock: MockPaymentProvider;

beforeEach(() => {
  psbMock = new MockPaymentProvider("psb");
  flwMock = new MockPaymentProvider("flutterwave");
  swervMock = new MockPaymentProvider("swerv");

  PaymentProviderFactory.override("psb", psbMock);
  PaymentProviderFactory.override("flutterwave", flwMock);
  PaymentProviderFactory.override("swerv", swervMock);
});

afterEach(() => {
  PaymentProviderFactory.reset();
});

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
    expect(swervMock.calls("createVirtualAccount")).toHaveLength(0);
  });

  it("retries on ProviderUnavailableError and eventually succeeds", async () => {
    let callCount = 0;
    psbMock.setResponse("createVirtualAccount", undefined);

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
  }, 15_000);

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

    expect(callCount).toBe(1);
  });
});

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
    expect(result.bvn).not.toBe("12345678901");
    expect(result.bvn).toMatch(/^\*+\d{4}$/);
  });
});

describe("PaymentService.verifyNin", () => {
  it("routes to 9PSB, not Flutterwave or the card issuer", async () => {
    psbMock.setResponse("verifyNin", fixture_ninVerified);
    const result = await PaymentService.verifyNin("12345678901", { phoneNo: "08030000000" });
    expect(result.verified).toBe(true);
    expect(psbMock.calls("verifyNin")).toHaveLength(1);
    expect(flwMock.calls("verifyNin")).toHaveLength(0);
    expect(swervMock.calls("verifyNin")).toHaveLength(0);
  });
});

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

describe("PaymentService.disburseFunds", () => {
  it("routes to 9PSB and returns DisbursementDTO", async () => {
    psbMock.setResponse("disburseFunds", fixture_disbursement);
    const result = await PaymentService.disburseFunds({
      amount: 50000,
      reference: "PP-WD-001",
      narration: "Test withdrawal",
      destinationBankCode: "058",
      destinationAccountNumber: "0123456789",
      destinationAccountName: "JOHN A DOE",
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
        destinationAccountName: "JOHN A DOE",
        sourceAccountNumber: "9900000001",
      }),
    ).rejects.toThrow(DuplicateTransactionError);

    expect(callCount).toBe(1);
  });
});

describe("PaymentService.verifyTransaction", () => {
  it("routes to 9PSB and returns TransactionStatusDTO", async () => {
    psbMock.setResponse("verifyTransaction", fixture_transactionStatus);
    const result = await PaymentService.verifyTransaction("PP-XFER-1001");
    expect(result.status).toBe("SUCCESS");
    expect(result.amount).toBe(10000);
  });
});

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

describe("PaymentService exposes no card or customer methods", () => {
  const REMOVED = [
    "createVirtualCard",
    "getVirtualCard",
    "listVirtualCards",
    "freezeVirtualCard",
    "unfreezeVirtualCard",
    "terminateVirtualCard",
    "fundVirtualCard",
    "withdrawFromVirtualCard",
    "getCardTransactions",
    "createCustomer",
    "verifyCustomerAddress",
    "getCustomer",
    "terminateCustomerCards",
    "listMerchantTokens",
    "revokeMerchantToken",
  ] as const;

  it.each(REMOVED)("%s is not on PaymentService", (method) => {
    expect(PaymentService).not.toHaveProperty(method);
  });

  it("the banking and card-funding methods are untouched", () => {
    for (const kept of [
      "createVirtualAccount",
      "initializeCardPayment",
      "verifyCardPayment",
      "verifyBvn",
      "upgradeWalletTier",
      "disburseFunds",
    ]) {
      expect(PaymentService).toHaveProperty(kept);
    }
  });

  it("no vendor name is hardcoded against a card operation any more", () => {
    const src = readFileSync(join(__dirname, "..", "PaymentService.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");

    for (const vendor of ["psb", "swerv", "flutterwave", "vtpass"]) {
      for (const shape of [`getProvider("${vendor}")`, `callWithRetry("${vendor}"`]) {
        if (src.includes(shape)) {
          const at = src.indexOf(shape);
          const around = src.slice(Math.max(0, at - 600), at);
          expect(
            around,
            `a card operation is hardcoded to "${vendor}" — card routing must go through`
              + ` card_provider_adapter, which resolves the CARD'S recorded issuer`,
          ).not.toMatch(/VirtualCard|MerchantToken|Customer\(|CardTransactions/);
        }
      }
    }
  });
});

describe("PaymentService.checkAllProviders", () => {
  it("aggregates health from all registered providers", async () => {
    psbMock.setResponse("checkProviderHealth", { ...fixture_healthHealthy, provider: "psb" });
    flwMock.setResponse("checkProviderHealth", { ...fixture_healthHealthy, provider: "flutterwave" });
    swervMock.setResponse("checkProviderHealth", { ...fixture_healthUnhealthy, provider: "swerv" });

    const results = await PaymentService.checkAllProviders();
    expect(results).toHaveLength(PaymentProviderFactory.listProviders().length);
    expect(results).toHaveLength(3);

    const psbHealth = results.find((r) => r.provider === "psb");
    const swervHealth = results.find((r) => r.provider === "swerv");
    expect(psbHealth?.healthy).toBe(true);
    expect(swervHealth?.healthy).toBe(false);
  });

  it("returns unhealthy entry for a provider that throws during health check", async () => {
    psbMock.setError("checkProviderHealth", new Error("Connection refused"));
    flwMock.setResponse("checkProviderHealth", { ...fixture_healthHealthy, provider: "flutterwave" });
    swervMock.setResponse("checkProviderHealth", { ...fixture_healthHealthy, provider: "swerv" });

    const results = await PaymentService.checkAllProviders();
    const psbHealth = results.find((r) => r.provider === "psb");
    expect(psbHealth?.healthy).toBe(false);
    expect(psbHealth?.message).toContain("Connection refused");
  });
});

describe("Cross-provider isolation", () => {
  it("9PSB operations never touch the Flutterwave or card-issuer adapters", async () => {
    psbMock.setResponse("getBanks", fixture_banks);
    psbMock.setResponse("verifyBankAccount", fixture_bankAccount);
    psbMock.setResponse("verifyTransaction", fixture_transactionStatus);

    await PaymentService.getBanks();
    await PaymentService.verifyBankAccount("0123456789", "058");
    await PaymentService.verifyTransaction("PP-XFER-1001");

    expect(flwMock.calls("getBanks")).toHaveLength(0);
    expect(swervMock.calls("getBanks")).toHaveLength(0);
    expect(flwMock.calls("verifyBankAccount")).toHaveLength(0);
    expect(swervMock.calls("verifyBankAccount")).toHaveLength(0);
  });

});
