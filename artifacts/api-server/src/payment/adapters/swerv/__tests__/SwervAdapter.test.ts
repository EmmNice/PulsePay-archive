import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createCipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SwervAdapter, parseSwervTier } from "../../SwervAdapter.js";
import { IndeterminateOutcomeError, UnsupportedOperationError, ValidationError, NotFoundError } from "../../../types/errors.js";
import type { SwervVirtualCard } from "../types.js";
import { SwervFundNotSettledError, fundingDefinitelyFailed } from "../fundSettlement.js";

const BUSINESS_ID = "bus_mviuNSMKi74vTY8yvfP6nQ";
const PAN = "5412750112345678";
const CVV = "123";

const request = vi.fn();

const REAL_DELAYS = SwervAdapter.FUND_CONFIRM_DELAYS_MS;
vi.mock("../SwervClient.js", async () => {
  const actual = await vi.importActual<typeof import("../SwervClient.js")>("../SwervClient.js");
  return {
    ...actual,
    swervClient: {
      request: (...args: unknown[]) => request(...args),
      describeToken: () => ({ cached: false, expiresInMs: null }),
      resetToken: () => {},
      get configured() {
        return true;
      },
    },
  };
});

const getProviderCustomerId = vi.fn();
vi.mock("../../../providerCustomers.js", () => ({
  getProviderCustomerId: (...args: unknown[]) => getProviderCustomerId(...args),
  saveProviderCustomer: vi.fn(),
  getProviderCustomer: vi.fn(),
  findUserByProviderCustomerId: vi.fn(),
}));

function encryptAsSwerv(payload: unknown): string {
  const key = Buffer.from(BUSINESS_ID.slice(-16), "utf8");
  const iv = Buffer.from(BUSINESS_ID.slice(0, 16), "utf8");
  const cipher = createCipheriv("aes-128-cbc", key, iv);
  return Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]).toString("base64");
}

const swervCard = (over: Partial<SwervVirtualCard> = {}): SwervVirtualCard => ({
  id: "card_123456789",
  currency: "USD",
  issuer: "VISA",
  type: "DEFAULT",
  status: "ACTIVE",
  freeze: false,
  balance: 2500,
  masked_pan: "•••• •••• •••• 5678",
  name_on_card: "JANE DOE",
  expiry: "12/28",
  ...over,
});

let adapter: SwervAdapter;

beforeEach(() => {
  process.env.SWERV_BUSINESS_ID = BUSINESS_ID;
  process.env.SWERV_SECRET_KEY = "sk_test_value";
  process.env.SWERV_BASE_URL = "https://sandbox.swervpay.co/api/v1";
  vi.clearAllMocks();
  getProviderCustomerId.mockResolvedValue("cus_swerv_001");
  SwervAdapter.FUND_CONFIRM_DELAYS_MS = [0, 0, 0];
  adapter = new SwervAdapter();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  for (const k of [
    "SWERV_BUSINESS_ID",
    "SWERV_SECRET_KEY",
    "SWERV_BASE_URL",
    "SWERV_ALLOW_MONEY_MOVEMENT",
    "SWERV_USD_CARD_ISSUER",
    "SWERV_USD_CARD_TYPE",
    "SWERV_AMOUNT_UNIT",
  ]) {
    delete process.env[k];
  }
  vi.restoreAllMocks();
});

function createVirtualCard(
  params: Parameters<SwervAdapter["createVirtualCard"]>[0],
) {
  return adapter.createVirtualCard({
    cardholder: {
      phone: "08012345678",
      documentType: "NIN",
      documentNumber: "12345678901",
    },
    ...params,
  });
}

describe("provider identity", () => {
  it("identifies itself as swerv", () => {
    expect(adapter.providerName).toBe("swerv");
  });
});

describe("createVirtualCard", () => {
  it("sends the customer id, currency, issuer and type Swerv requires", async () => {
    request
      .mockResolvedValueOnce({ card_id: "card_new_1", message: "ok" })
      .mockResolvedValueOnce(swervCard({ id: "card_new_1" }));

    await createVirtualCard({
      userId: "user-1",
      currency: "USD",
      nameOnCard: "JANE DOE",
    });

    const [method, path, body] = request.mock.calls[0];
    expect(method).toBe("POST");
    expect(path).toBe("/cards");
    expect(body).toMatchObject({
      currency: "USD",
      customer_id: "cus_swerv_001",
      issuer: "MASTERCARD",
      type: "LITE",
      name_on_card: "JANE DOE",
      phone_number: "+2348012345678",
      document: {
        document_type: "NIN",
        document_number: "12345678901",
      },
    });
  });

  it("sends the MINIMUM amount, because Swerv requires the field to be greater than zero", async () => {
    request
      .mockResolvedValueOnce({ card_id: "card_new_1" })
      .mockResolvedValueOnce(swervCard({ id: "card_new_1" }));

    await createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" });

    const body = request.mock.calls[0][2] as Record<string, unknown>;
    expect(body).toHaveProperty("amount", 1);
  });

  it("never sends a customer-supplied figure in that field", async () => {
    request
      .mockResolvedValueOnce({ card_id: "card_new_2" })
      .mockResolvedValueOnce(swervCard({ id: "card_new_2" }));

    await createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" });

    const body = request.mock.calls[0][2] as Record<string, unknown>;
    expect(body.amount).toBe(1);
    expect(body.amount).not.toBe(1000);
    expect(body.amount).not.toBe(10);
  });

  it("refuses to pre-fund at creation, rather than guess a 100x unit ambiguity", async () => {
    await expect(
      createVirtualCard({
        userId: "u",
        currency: "USD",
        nameOnCard: "N",
        fundingAmountUsd: 10,
      }),
    ).rejects.toThrow(/MAJOR unit/i);
  });

  it("refuses before calling the provider, so no card is created unfunded", async () => {
    request.mockClear();
    await expect(
      createVirtualCard({
        userId: "u",
        currency: "USD",
        nameOnCard: "N",
        fundingAmountUsd: 10,
      }),
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it("points the caller at fundVirtualCard instead of leaving them stuck", async () => {
    const err = await createVirtualCard({
      userId: "u",
      currency: "USD",
      nameOnCard: "N",
      fundingAmountUsd: 10,
    }).then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("fundVirtualCard");
  });

  it("still issues normally when no pre-funding is requested", async () => {
    request
      .mockResolvedValueOnce({ card_id: "card_new_1" })
      .mockResolvedValueOnce(swervCard({ id: "card_new_1" }));

    const card = await createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" });

    expect(card.cardId).toBe("card_new_1");
    expect(request.mock.calls[0][2]).toHaveProperty("amount", 1);
  });

  it("refuses to pre-fund when money movement is switched off", async () => {
    process.env.SWERV_ALLOW_MONEY_MOVEMENT = "false";
    await expect(
      createVirtualCard({
        userId: "u",
        currency: "USD",
        nameOnCard: "N",
        fundingAmountUsd: 10,
      }),
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it("reads the card back so the caller gets populated details", async () => {
    request
      .mockResolvedValueOnce({ card_id: "card_new_1" })
      .mockResolvedValueOnce(swervCard({ id: "card_new_1" }));

    const card = await createVirtualCard({
      userId: "u",
      currency: "USD",
      nameOnCard: "JANE DOE",
    });

    expect(request.mock.calls[1][0]).toBe("GET");
    expect(request.mock.calls[1][1]).toBe("/cards/card_new_1");
    expect(card.cardId).toBe("card_new_1");
    expect(card.status).toBe("active");
  });

  it("returns a pending card rather than throwing when the read-back fails", async () => {
    request
      .mockResolvedValueOnce({ card_id: "card_new_1" })
      .mockRejectedValueOnce(new Error("not ready yet"));

    const card = await createVirtualCard({
      userId: "u",
      currency: "USD",
      nameOnCard: "JANE DOE",
    });

    expect(card.cardId).toBe("card_new_1");
    expect(card.status).toBe("pending");
    expect(card.maskedNumber).toBe("•••• •••• •••• ••••");
    expect(card.isMock).toBe(false);
  });

  it("fabricates nothing on the pending path", async () => {
    request
      .mockResolvedValueOnce({ card_id: "card_new_1" })
      .mockRejectedValueOnce(new Error("not ready"));

    const card = await createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" });

    expect(card.fullCardNumber).toBeUndefined();
    expect(card.cvv).toBeUndefined();
    expect(card.expiryMonth).toBe("");
    expect(card.balance).toBe(0);
  });

  it("fails clearly when the user has no Swerv customer id", async () => {
    getProviderCustomerId.mockResolvedValue(null);

    await expect(
      createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(request).not.toHaveBeenCalled();
  });

  it("names the missing precondition rather than letting Swerv reject it", async () => {
    getProviderCustomerId.mockResolvedValue(null);
    await expect(
      createVirtualCard({ userId: "user-42", currency: "USD", nameOnCard: "N" }),
    ).rejects.toThrow(/customer/i);
  });

  it("classifies a 2xx response without card_id as indeterminate", async () => {
    request.mockResolvedValueOnce({ message: "queued" });
    await expect(
      createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" }),
    ).rejects.toBeInstanceOf(IndeterminateOutcomeError);
  });
});

describe("currency / issuer / type validation", () => {
  it("uses VERVE/DEFAULT for NGN, the only combination Swerv accepts for naira", async () => {
    request
      .mockResolvedValueOnce({ card_id: "card_ngn" })
      .mockResolvedValueOnce(swervCard({ id: "card_ngn", currency: "NGN", issuer: "Verve" }));

    await createVirtualCard({ userId: "u", currency: "NGN", nameOnCard: "N" });

    expect(request.mock.calls[0][2]).toMatchObject({ issuer: "VERVE", type: "DEFAULT" });
  });

  it("ignores the USD issuer settings when issuing naira", async () => {
    process.env.SWERV_USD_CARD_ISSUER = "MASTERCARD";
    process.env.SWERV_USD_CARD_TYPE = "LITE";
    request
      .mockResolvedValueOnce({ card_id: "card_ngn2" })
      .mockResolvedValueOnce(swervCard({ id: "card_ngn2", currency: "NGN", issuer: "Verve" }));

    await createVirtualCard({ userId: "u", currency: "NGN", nameOnCard: "N" });

    expect(request.mock.calls[0][2]).toMatchObject({ issuer: "VERVE", type: "DEFAULT" });
  });

  it("still refuses a currency PulsePay has not contracted", async () => {
    await expect(
      createVirtualCard({ userId: "u", currency: "GBP", nameOnCard: "N" }),
    ).rejects.toThrow(/USD, NGN cards only/i);
  });

  it("refuses an uncontracted currency before touching the provider at all", async () => {
    request.mockClear();
    await expect(
      createVirtualCard({ userId: "u", currency: "GBP", nameOnCard: "N" }),
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it("says it is a commercial limit, not a provider limitation", async () => {
    const outcome = await adapter
      .createVirtualCard({ userId: "u", currency: "GBP", nameOnCard: "N" })
      .then(
        () => null,
        (e: unknown) => e,
      );

    expect(outcome, "createVirtualCard resolved for GBP — it must reject").toBeInstanceOf(Error);
    const message = (outcome as Error).message;

    expect(message).toMatch(/no commercial agreement/i);
    expect(message).toContain("CONTRACTED_CURRENCIES");
    expect(message).toMatch(/may well offer it/i);
  });

  it("still records NGN/VERVE as something Swerv itself offers", async () => {
    const src = readFileSync(
      join(__dirname, "..", "..", "SwervAdapter.ts"),
      "utf8",
    );
    expect(src).toMatch(/NGN:\s*\{\s*VERVE/);
    expect(src).toContain("CONTRACTED_CURRENCIES");
  });

  it("rejects MASTERCARD/DEFAULT, which Swerv does not offer", async () => {
    process.env.SWERV_USD_CARD_ISSUER = "MASTERCARD";
    process.env.SWERV_USD_CARD_TYPE = "DEFAULT";

    await expect(
      createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(request).not.toHaveBeenCalled();
  });

  it("accepts LITE, which Swerv supports for USD on both networks", async () => {
    process.env.SWERV_USD_CARD_ISSUER = "VISA";
    process.env.SWERV_USD_CARD_TYPE = "LITE";
    request
      .mockResolvedValueOnce({ card_id: "card_lite" })
      .mockResolvedValueOnce(swervCard({ id: "card_lite", type: "LITE" }));

    await createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" });

    expect(request.mock.calls[0][2]).toMatchObject({ issuer: "VISA", type: "LITE" });
  });

  it("accepts MASTERCARD with LITE, the combination Swerv documents for USD", async () => {
    process.env.SWERV_USD_CARD_ISSUER = "MASTERCARD";
    process.env.SWERV_USD_CARD_TYPE = "LITE";
    request
      .mockResolvedValueOnce({ card_id: "card_mc" })
      .mockResolvedValueOnce(swervCard({ id: "card_mc", issuer: "MASTERCARD", type: "LITE" }));

    await createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" });

    expect(request.mock.calls[0][2]).toMatchObject({ issuer: "MASTERCARD", type: "LITE" });
  });

  it("explains that COOPERATE needs company data", async () => {
    process.env.SWERV_USD_CARD_ISSUER = "VISA";
    process.env.SWERV_USD_CARD_TYPE = "COOPERATE";
    await expect(
      createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" }),
    ).rejects.toThrow(/rc_number|company/i);
  });

  it("refuses a currency Swerv does not issue", async () => {
    await expect(
      createVirtualCard({ userId: "u", currency: "GBP", nameOnCard: "N" }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("getVirtualCard mapping", () => {
  it("maps Swerv's `issuer` onto PulsePay's `cardType`", async () => {
    request.mockResolvedValueOnce(swervCard({ issuer: "MASTERCARD" }));
    const card = await adapter.getVirtualCard("card_123456789");
    expect(card.cardType).toBe("MASTERCARD");
  });

  it("reports a frozen card as frozen even though Swerv says status ACTIVE", async () => {
    request.mockResolvedValueOnce(swervCard({ status: "ACTIVE", freeze: true }));
    const card = await adapter.getVirtualCard("card_123456789");
    expect(card.status).toBe("frozen");
  });

  it("decrypts the AES envelope to supply the PAN and CVV", async () => {
    request.mockResolvedValueOnce(
      swervCard({
        encrypted_details: encryptAsSwerv({ card_number: PAN, cvv: CVV, expiry: "09/29" }),
        masked_pan: undefined,
      }),
    );

    const card = await adapter.getVirtualCard("card_123456789");

    expect(card.fullCardNumber).toBe(PAN);
    expect(card.cvv).toBe(CVV);
    expect(card.expiryMonth).toBe("09");
    expect(card.expiryYear).toBe("2029");
    expect(card.maskedNumber).toBe("•••• •••• •••• 5678");
  });

  it("falls back to the plaintext fields when there is no envelope", async () => {
    request.mockResolvedValueOnce(swervCard({ card_number: PAN, cvv: CVV }));
    const card = await adapter.getVirtualCard("card_123456789");
    expect(card.fullCardNumber).toBe(PAN);
    expect(card.cvv).toBe(CVV);
  });

  it("still returns status and balance when the envelope cannot be decrypted", async () => {
    request.mockResolvedValueOnce(
      swervCard({ encrypted_details: "bm90LXZhbGlkLWNpcGhlcnRleHQ=", balance: 4200 }),
    );

    const card = await adapter.getVirtualCard("card_123456789");

    expect(card.status).toBe("active");
    expect(card.balance).toBe(42);
    expect(card.fullCardNumber).toBeUndefined();
  });

  it("reports an unrecognised status as pending, never as active", async () => {
    request.mockResolvedValueOnce(swervCard({ status: "WOBBLE", freeze: false }));
    const card = await adapter.getVirtualCard("card_123456789");
    expect(card.status).toBe("pending");
  });

  it("converts the balance from the smallest currency unit", async () => {
    request.mockResolvedValueOnce(swervCard({ balance: 2500 }));
    const card = await adapter.getVirtualCard("card_123456789");
    expect(card.balance).toBe(25);
  });

  it("honours the major-unit override when reading a balance", async () => {
    process.env.SWERV_AMOUNT_UNIT = "major";
    request.mockResolvedValueOnce(swervCard({ balance: 25 }));
    expect((await adapter.getVirtualCard("card_123456789")).balance).toBe(25);
  });

  it("never claims a Swerv card is a mock", async () => {
    request.mockResolvedValueOnce(swervCard());
    expect((await adapter.getVirtualCard("card_123456789")).isMock).toBe(false);
  });

  it("raises NotFoundError when Swerv returns nothing usable", async () => {
    request.mockResolvedValueOnce({});
    await expect(adapter.getVirtualCard("card_missing")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("URL-encodes the card id", async () => {
    request.mockResolvedValueOnce(swervCard({ id: "card/with slash" }));
    await adapter.getVirtualCard("card/with slash");
    expect(request.mock.calls[0][1]).toBe("/cards/card%2Fwith%20slash");
  });
});

describe("freeze / unfreeze / terminate", () => {
  it.each([
    ["freezeVirtualCard", "freeze", "frozen"],
    ["unfreezeVirtualCard", "unfreeze", "active"],
  ])("%s posts to /%s and reports %s", async (method, path, status) => {
    request.mockResolvedValueOnce({ message: "ok" });

    const result = await (adapter as unknown as Record<string, (id: string) => Promise<{ status: string }>>)[
      method
    ]("card_1");

    expect(request).toHaveBeenCalledWith("POST", `/cards/card_1/${path}`);
    expect(result.status).toBe(status);
  });

  it("terminateVirtualCard posts to /terminate", async () => {
    request.mockResolvedValueOnce({ message: "ok" });
    await adapter.terminateVirtualCard("card_1");
    expect(request).toHaveBeenCalledWith("POST", "/cards/card_1/terminate");
  });

  it("surfaces a provider refusal as a PaymentError rather than swallowing it", async () => {
    const { SwervApiError } = await import("../SwervClient.js");
    request.mockRejectedValueOnce(
      new SwervApiError({ message: "card already terminated", status: 400, operation: "POST /cards/c/freeze" }),
    );
    await expect(adapter.freezeVirtualCard("card_1")).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("setCardPin", () => {
  it("PATCHes the PIN for a Verve card", async () => {
    request.mockResolvedValueOnce({ message: "ok" });
    await adapter.setCardPin("card_1", "1234");
    expect(request).toHaveBeenCalledWith("PATCH", "/cards/card_1/pin", { pin: "1234" });
  });

  it.each(["123", "12345", "abcd", "", "12 4"])("rejects %o before calling Swerv", async (pin) => {
    await expect(adapter.setCardPin("card_1", pin)).rejects.toBeInstanceOf(ValidationError);
    expect(request).not.toHaveBeenCalled();
  });
});

describe("getCardTransactions", () => {
  it("maps the provider's transaction shape onto the DTO", async () => {
    request.mockResolvedValueOnce([
      {
        id: "txn_1",
        reference: "ref_1",
        amount: 1250,
        currency: "USD",
        type: "DEBIT",
        category: "Transaction",
        status: "APPROVED",
        merchant_name: "Google Inc",
        created_at: "2026-08-31T10:00:00Z",
        description: "Google Cloud",
      },
    ]);

    const [txn] = await adapter.getCardTransactions("card_1");

    expect(txn).toEqual({
      id: "txn_1",
      type: "DEBIT",
      amount: 12.5,
      currency: "USD",
      description: "Google Cloud",
      merchantName: "Google Inc",
      date: "2026-08-31T10:00:00Z",
      status: "SUCCESS",
      reference: "ref_1",
      category: "Transaction",
      providerTransactionId: "txn_1",
    });
  });

  it("gives the transaction id ALONE, never falling back to the reference", async () => {
    request.mockResolvedValueOnce([
      { reference: "ref_only", amount: 100, currency: "USD", status: "APPROVED" },
    ]);

    const [txn] = await adapter.getCardTransactions("card_1");

    expect(txn.id).toBe("ref_only");
    expect(txn.reference).toBe("ref_only");
    expect(txn.providerTransactionId).toBeNull();
  });

  it("keeps a NUMERIC transaction id as its digits rather than dropping it", async () => {
    request.mockResolvedValueOnce([
      { id: 918273, amount: 100, currency: "USD", status: "APPROVED" } as any,
    ]);

    const [txn] = await adapter.getCardTransactions("card_1");

    expect(txn.providerTransactionId).toBe("918273");
  });

  it("carries a WITHDRAW category through, which is what lets a lost settlement be recovered", async () => {
    request.mockResolvedValueOnce([
      {
        id: "txn_w",
        amount: 100,
        currency: "USD",
        type: "DEBIT",
        category: "WITHDRAW",
        status: "APPROVED",
        created_at: "2026-09-09T10:00:00Z",
      },
    ]);

    const [txn] = await adapter.getCardTransactions("card_1");

    expect(txn.category).toBe("WITHDRAW");
    expect(txn.status).toBe("SUCCESS");
    expect(txn.amount).toBe(1);
  });

  it("leaves the category null when the provider does not classify a transaction", async () => {
    request.mockResolvedValueOnce([
      { id: "txn_x", amount: 100, currency: "USD", type: "DEBIT", status: "APPROVED" },
    ]);

    const [txn] = await adapter.getCardTransactions("card_1");

    expect(txn.category).toBeNull();
  });

  it("records Swerv's REVERSE as REVERSED", async () => {
    request.mockResolvedValueOnce([{ id: "t", amount: 100, currency: "USD", status: "REVERSE" }]);
    expect((await adapter.getCardTransactions("card_1"))[0].status).toBe("REVERSED");
  });

  it("keeps DECLINED distinct from FAILED", async () => {
    request.mockResolvedValueOnce([
      { id: "a", amount: 100, currency: "USD", status: "DECLINED" },
      { id: "b", amount: 100, currency: "USD", status: "FAILED" },
    ]);
    const txns = await adapter.getCardTransactions("card_1");
    expect(txns[0].status).toBe("DECLINED");
    expect(txns[1].status).toBe("FAILED");
  });

  it("treats a FUNDING row as a credit to the card", async () => {
    request.mockResolvedValueOnce([
      { id: "t", amount: 5000, currency: "USD", type: "DEBIT", category: "FUNDING", status: "COMPLETED" },
    ]);
    expect((await adapter.getCardTransactions("card_1"))[0].type).toBe("CREDIT");
  });

  it("paginates explicitly rather than relying on the provider's default", async () => {
    request.mockResolvedValueOnce([]);
    await adapter.getCardTransactions("card_1");
    expect(request.mock.calls[0][3]).toMatchObject({ query: { page: 1, limit: 50 } });
  });

  it("returns an empty list when the provider sends a non-array", async () => {
    request.mockResolvedValueOnce({ message: "no transactions" });
    expect(await adapter.getCardTransactions("card_1")).toEqual([]);
  });
});

describe("createCustomer", () => {
  const address = { street: "12 Admiralty Way", city: "Lekki", state: "Lagos", postalCode: "106104" };
  const jane = {
    firstName: "Jane",
    lastName: "Doe",
    email: "j@d.co",
    bvn: "22222222222",
    dateOfBirth: "1994-04-12",
    phone: "08012345678",
    address,
  };

  it("creates the customer, then submits tier ONE KYC with the full address (Swerv rejects tier '1')", async () => {
    request
      .mockResolvedValueOnce({ id: "cus_1", first_name: "Jane", last_name: "Doe", email: "j@d.co", status: "PENDING", tier: "" })
      .mockResolvedValueOnce({ message: "ok" })
      .mockResolvedValueOnce({ id: "cus_1", status: "APPROVED", tier: "ONE" });

    const customer = await adapter.createCustomer(jane);

    expect(request.mock.calls[0][1]).toBe("/customers");
    expect(request.mock.calls[0][2]).toMatchObject({ firstname: "Jane", lastname: "Doe", email: "j@d.co" });
    expect(request.mock.calls[0][2]).not.toHaveProperty("bvn");

    expect(request.mock.calls[1][1]).toBe("/customers/cus_1/kyc");
    expect(request.mock.calls[1][2]).toEqual({
      tier: "ONE",
      information: {
        bvn: "22222222222",
        date_of_birth: "1994/04/12",
        phone_number: "+2348012345678",
        address: "12 Admiralty Way",
        city: "Lekki",
        state: "Lagos",
        postal_code: "106104",
        country: "NG",
      },
    });

    // Stored as Swerv holds it after the KYC, not as the pre-KYC record.
    expect(request.mock.calls[2][0]).toBe("GET");
    expect(customer.customerId).toBe("cus_1");
    expect(customer.status).toBe("APPROVED");
    expect(customer.providerTier).toBe("ONE");
    expect(customer.kycError).toBeUndefined();
  });

  it("keeps the customer id and reports the rejected KYC, so the retry submits KYC instead of creating again", async () => {
    request
      .mockResolvedValueOnce({ id: "cus_1", status: "ACTIVE" })
      .mockRejectedValueOnce(new Error("kyc rejected"));

    const customer = await adapter.createCustomer(jane);

    expect(customer.customerId).toBe("cus_1");
    expect(customer.status).toBe("PENDING");
    expect(customer.kycError).toBeTruthy();
  });

  it("never logs the BVN", async () => {
    const errorSpy = vi.spyOn(console, "error");
    request
      .mockResolvedValueOnce({ id: "cus_1", status: "ACTIVE" })
      .mockRejectedValueOnce(new Error("kyc rejected"));

    await adapter.createCustomer(jane);

    const logged = errorSpy.mock.calls.flat().join(" ");
    expect(logged).not.toContain("22222222222");
  });

  it.each([
    ["no BVN", { bvn: "" }],
    ["a short BVN", { bvn: "1234" }],
    ["no email", { email: "" }],
    ["no postcode", { address: { ...address, postalCode: "" } }],
    ["no address", { address: undefined }],
  ])("creates nothing at Swerv with %s", async (_label, change) => {
    await expect(adapter.createCustomer({ ...jane, ...(change as object) })).rejects.toBeInstanceOf(ValidationError);
    expect(request).not.toHaveBeenCalled();
  });

  it("throws when Swerv returns no customer id", async () => {
    request.mockResolvedValueOnce({ message: "queued" });
    await expect(adapter.createCustomer(jane)).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("verifyCustomerAddress", () => {
  it("submits the address through the KYC endpoint and re-reads the customer", async () => {
    request
      .mockResolvedValueOnce({ message: "ok" })
      .mockResolvedValueOnce({ id: "cus_1", status: "APPROVED", first_name: "Jane" });

    const customer = await adapter.verifyCustomerAddress({
      customerId: "cus_1",
      address: "12 Admiralty Way",
      city: "Lagos",
      state: "Lagos",
      documentType: "NIN",
      documentUrl: "https://example.com/doc.jpg",
    });

    expect(request.mock.calls[0][1]).toBe("/customers/cus_1/kyc");
    expect(request.mock.calls[0][2]).toMatchObject({
      tier: "ONE",
      information: { address: "12 Admiralty Way", city: "Lagos", state: "Lagos", country: "NG" },
      document: { document: "https://example.com/doc.jpg", document_type: "NIN" },
    });
    expect(customer.status).toBe("APPROVED");
  });
});

describe("submitCustomerKyc follows Swerv's tier contract", () => {
  const verified = {
    tier: 2,
    firstName: "Ada",
    lastName: "Obi",
    email: "ada@example.com",
    phone: "08031234567",
    dateOfBirth: "1995-04-12",
    bvn: "22222222222",
    documentType: "NIN",
    documentNumber: "12345678901",
    country: "NG",
    address: { street: "12 Awolowo Road", city: "Ikoyi", state: "Lagos", postalCode: "101233" },
  } as never;
  const withImages = {
    ...(verified as object),
    documentImageUrl: "https://files.example/doc.jpg",
    passportPhotoUrl: "https://files.example/photo.jpg",
  } as never;

  it("sends tier ONE with the full information block when no document images exist", async () => {
    request
      .mockResolvedValueOnce({ message: "Customer kyc submitted successfully" })
      .mockResolvedValueOnce({ id: "cus_1", status: "APPROVED", tier: "ONE" });

    await adapter.submitCustomerKyc({ customerId: "cus_1", profile: verified });

    expect(request.mock.calls[0][1]).toBe("/customers/cus_1/kyc");
    const body = request.mock.calls[0][2] as Record<string, unknown>;
    expect(body).toMatchObject({
      tier: "ONE",
      information: { bvn: "22222222222", postal_code: "101233", country: "NG", phone_number: expect.any(String) },
    });
    expect(body.document).toBeUndefined();
  });

  it("sends FULL with the document block, image URLs included, when PulsePay holds them", async () => {
    request
      .mockResolvedValueOnce({ message: "ok" })
      .mockResolvedValueOnce({ id: "cus_1", status: "APPROVED", tier: "TWO" });

    await adapter.submitCustomerKyc({ customerId: "cus_1", profile: withImages });
    const body = request.mock.calls[0][2] as Record<string, unknown>;

    expect(body.tier).toBe("FULL");
    expect(body.document).toEqual({
      document_type: "NIN",
      document_number: "12345678901",
      document: "https://files.example/doc.jpg",
      passport: "https://files.example/photo.jpg",
    });
    expect((body.information as Record<string, unknown>).document).toBeUndefined();
  });

  it.each([["documentType"], ["documentNumber"]])(
    "refuses rather than sending a blank %s with FULL",
    async (field) => {
      request.mockClear();
      await expect(
        adapter.submitCustomerKyc({
          customerId: "cus_1",
          profile: { ...(withImages as object), [field]: undefined } as never,
        }),
      ).rejects.toThrow(new RegExp(field));
      expect(request).not.toHaveBeenCalled();
    },
  );
});

describe("customer status mapping", () => {
  it.each([
    ["ACTIVE", "ACTIVE"],
    ["APPROVED", "APPROVED"],
    ["verified", "APPROVED"],
    ["FAILED", "FAILED"],
    ["rejected", "FAILED"],
    ["blocked", "FAILED"],
    ["suspended", "FAILED"],
  ])("maps %o to %o", async (raw, expected) => {
    request.mockResolvedValueOnce({ id: "cus_1", status: raw });
    expect((await adapter.getCustomer("cus_1")).status).toBe(expected);
  });

  it("maps a blacklisted customer to FAILED whatever the status says", async () => {
    request.mockResolvedValueOnce({ id: "cus_1", status: "ACTIVE", is_blacklisted: true });
    expect((await adapter.getCustomer("cus_1")).status).toBe("FAILED");
  });

  it("maps an unknown or absent status to PENDING, not to eligible", async () => {
    request.mockResolvedValueOnce({ id: "cus_1", status: "WOBBLE" });
    expect((await adapter.getCustomer("cus_1")).status).toBe("PENDING");
    request.mockResolvedValueOnce({ id: "cus_1" });
    expect((await adapter.getCustomer("cus_1")).status).toBe("PENDING");
  });
});

describe("fund and withdraw", () => {
  const fundCompleted = (over: Record<string, unknown> = {}) => ({
    message: "ok",
    transaction: {
      id: "txn_fund_001",
      reference: "SWV-FUND-001",
      status: "COMPLETED",
      category: "funding",
      type: "CREDIT",
      ...over,
    },
  });

  it("funds through Swerv in the smallest currency unit", async () => {
    request.mockResolvedValueOnce(fundCompleted()).mockResolvedValueOnce(swervCard());
    await adapter.fundVirtualCard("card_123456789", 10, "USD");
    expect(request).toHaveBeenCalledWith("POST", "/cards/card_123456789/fund", { amount: 1000 });
  });

  it("withdraws through Swerv in the smallest currency unit", async () => {
    request.mockResolvedValueOnce({ message: "ok" }).mockResolvedValueOnce(swervCard());
    await adapter.withdrawFromVirtualCard("card_123456789", 10, "USD");
    expect(request).toHaveBeenCalledWith("POST", "/cards/card_123456789/withdraw", { amount: 1000 });
  });

  it("contains no FX logic — it is handed a USD figure and only changes the unit", async () => {
    request.mockResolvedValueOnce(fundCompleted()).mockResolvedValueOnce(swervCard());
    await adapter.fundVirtualCard("card_123456789", 12.34, "USD");
    expect(request).toHaveBeenCalledWith("POST", "/cards/card_123456789/fund", { amount: 1234 });
  });

  it("honours the major-unit override", async () => {
    process.env.SWERV_AMOUNT_UNIT = "major";
    request.mockResolvedValueOnce({ message: "ok" }).mockResolvedValueOnce(swervCard());
    await adapter.withdrawFromVirtualCard("card_123456789", 10, "USD");
    expect(request).toHaveBeenCalledWith("POST", "/cards/card_123456789/withdraw", { amount: 10 });
  });

  it("can be switched off without a deploy", async () => {
    process.env.SWERV_ALLOW_MONEY_MOVEMENT = "false";
    await expect(adapter.fundVirtualCard("card_1", 10, "USD")).rejects.toBeInstanceOf(
      UnsupportedOperationError,
    );
    await expect(adapter.withdrawFromVirtualCard("card_1", 10, "USD")).rejects.toBeInstanceOf(
      UnsupportedOperationError,
    );
    expect(request).not.toHaveBeenCalled();
  });

  it.each(["true", "TRUE", "1", "yes", ""])(
    "stays enabled for the value %o — only an explicit \"false\" disables it",
    async (value) => {
      process.env.SWERV_ALLOW_MONEY_MOVEMENT = value;
      request.mockResolvedValueOnce(fundCompleted()).mockResolvedValueOnce(swervCard());
      await adapter.fundVirtualCard("card_123456789", 1, "USD");
      expect(request).toHaveBeenCalled();
    },
  );

  it("returns the issuer's transaction id on a COMPLETED funding", async () => {
    request.mockResolvedValueOnce(fundCompleted()).mockResolvedValueOnce(swervCard());
    const receipt = await adapter.fundVirtualCard("card_123456789", 10, "USD");
    expect(receipt.providerTransactionId).toBe("txn_fund_001");
    expect(receipt.providerReference).toBe("SWV-FUND-001");
    expect(receipt.providerStatus).toBe("COMPLETED");
    expect(receipt.card.cardId).toBeTruthy();
  });

  it("accepts a lowercase status, because a status is not a case-sensitive protocol", async () => {
    request.mockResolvedValueOnce(fundCompleted({ status: "completed" })).mockResolvedValueOnce(swervCard());
    await expect(adapter.fundVirtualCard("card_123456789", 10, "USD")).resolves.toMatchObject({
      providerStatus: "COMPLETED",
    });
  });

  it.each(["FAILED", "DECLINED", "REJECTED", "CANCELLED", "REVERSED", "EXPIRED"])(
    "throws a DEFINITE failure on a %s funding, so the route refunds",
    async (status) => {
      request.mockResolvedValueOnce(fundCompleted({ status }));
      const err = await adapter.fundVirtualCard("card_123456789", 10, "USD").catch((e) => e);
      expect(err).toBeInstanceOf(SwervFundNotSettledError);
      expect((err as SwervFundNotSettledError).isDefiniteFailure).toBe(true);
    },
  );

  it("does NOT re-read the card when the funding was not settled", async () => {
    request.mockResolvedValueOnce(fundCompleted({ status: "FAILED" }));
    await adapter.fundVirtualCard("card_123456789", 10, "USD").catch(() => {});
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["PENDING", "an in-flight status"],
    ["PROCESSING", "an in-flight status"],
    ["APPROVED", "an authorisation, which is not a settlement"],
    ["SOMETHING_NEW", "a status this build has never seen"],
  ])("treats %s as INDETERMINATE, not a failure — %s", async (status) => {
    request.mockResolvedValueOnce(fundCompleted({ status }));
    const err = await adapter.fundVirtualCard("card_123456789", 10, "USD").catch((e) => e);
    expect(err).toBeInstanceOf(SwervFundNotSettledError);
    expect((err as SwervFundNotSettledError).isDefiniteFailure).toBe(false);
  });

  it("treats a missing transaction object as indeterminate, not success", async () => {
    request.mockResolvedValueOnce({ message: "ok" });
    const err = await adapter.fundVirtualCard("card_123456789", 10, "USD").catch((e) => e);
    expect(err).toBeInstanceOf(SwervFundNotSettledError);
    expect((err as SwervFundNotSettledError).isDefiniteFailure).toBe(false);
  });

  it("treats an entirely empty response as indeterminate", async () => {
    request.mockResolvedValueOnce(undefined);
    const err = await adapter.fundVirtualCard("card_123456789", 10, "USD").catch((e) => e);
    expect(err).toBeInstanceOf(SwervFundNotSettledError);
    expect((err as SwervFundNotSettledError).isDefiniteFailure).toBe(false);
  });

  it("does not classify a TRANSPORT failure as a definite failure", async () => {
    request.mockRejectedValueOnce(new Error("socket hang up"));
    const err = await adapter.fundVirtualCard("card_123456789", 10, "USD").catch((e) => e);
    expect(fundingDefinitelyFailed(err)).toBe(false);
  });

  it("still settles withdrawal by WEBHOOK, not by its own response", () => {
    expect(adapter.withdrawalSettlement).toBe("CONFIRMED_BY_WEBHOOK");
    expect((adapter as unknown as Record<string, unknown>).fundingSettlement).toBeUndefined();
  });
});

describe("operations Swerv cannot serve", () => {
  it("refuses listVirtualCards rather than returning an empty list", async () => {
    await expect(adapter.listVirtualCards("user-1")).rejects.toBeInstanceOf(
      UnsupportedOperationError,
    );
  });

  it("explains that virtual_cards is the authority for card ownership", async () => {
    await expect(adapter.listVirtualCards("user-1")).rejects.toThrow(/virtual_cards/);
  });

  it("refuses merchant token operations, which Swerv does not document", async () => {
    await expect(adapter.listMerchantTokens("card_1")).rejects.toBeInstanceOf(
      UnsupportedOperationError,
    );
    await expect(adapter.revokeMerchantToken("card_1", "t")).rejects.toBeInstanceOf(
      UnsupportedOperationError,
    );
  });

  it("refuses bulk customer card termination instead of substituting blacklist", async () => {
    await expect(adapter.terminateCustomerCards("cus_1")).rejects.toBeInstanceOf(
      UnsupportedOperationError,
    );
  });
});

describe("banking stays with 9PSB", () => {
  const bankingCalls: Array<[string, () => Promise<unknown>]> = [
    ["createVirtualAccount", () => adapter.createVirtualAccount({ accountReference: "r", accountName: "n", customerEmail: "e", customerName: "c" })],
    ["getVirtualAccount", () => adapter.getVirtualAccount("r")],
    ["verifyBvn", () => adapter.verifyBvn({ bvn: "1", name: "n", dateOfBirth: "d", mobileNo: "m" })],
    ["verifyNin", () => adapter.verifyNin("1")],
    ["completeIdentityOtp", () => adapter.completeIdentityOtp("r", "1")],
    ["upgradeWalletTier", () => adapter.upgradeWalletTier({ accountNumber: "a", bvn: "b", nin: "n", accountName: "an", phoneNumber: "p", tier: "2", email: "e" })],
    ["getBanks", () => adapter.getBanks()],
    ["verifyBankAccount", () => adapter.verifyBankAccount("a", "b")],
    ["disburseFunds", () => adapter.disburseFunds({ amount: 1, reference: "r", narration: "n", destinationBankCode: "b", destinationAccountNumber: "a", sourceAccountNumber: "s" })],
    ["getDisbursementStatus", () => adapter.getDisbursementStatus("r")],
    ["verifyTransaction", () => adapter.verifyTransaction("r")],
    ["initializeCardPayment", () => adapter.initializeCardPayment({ email: "e", amountNgn: 1, reference: "r", callbackUrl: "u" })],
    ["verifyCardPayment", () => adapter.verifyCardPayment("r")],
  ];

  for (const [name, call] of bankingCalls) {
    it(`${name} throws UnsupportedOperationError`, async () => {
      await expect(call()).rejects.toBeInstanceOf(UnsupportedOperationError);
    });
  }

  it("makes no HTTP call when refusing", async () => {
    await expect(adapter.getBanks()).rejects.toBeTruthy();
    expect(request).not.toHaveBeenCalled();
  });
});

describe("processWebhook", () => {
  it("maps a card.transaction event onto the standard envelope", async () => {
    const event = await adapter.processWebhook(
      {
        event: "card.transaction",
        data: {
          card_id: "card_1", reference: "ref_1", amount: 1250, currency: "USD",
          status: "APPROVED", type: "DEBIT", category: "Transaction", merchant_name: "Google Inc",
        },
      },
      "",
    );

    expect(event.provider).toBe("swerv");
    expect(event.eventType).toBe("card.transaction");
    expect(event.reference).toBe("ref_1");
    expect(event.amount).toBe(12.5);
    expect(event.currency).toBe("USD");
    expect(event.status).toBe("APPROVED");
    expect(event.metadata).toMatchObject({ cardId: "card_1", merchantName: "Google Inc" });
  });

  it("preserves the raw payload for audit", async () => {
    const raw = { event: "card.created", data: { id: "card_1" } };
    expect((await adapter.processWebhook(raw, "")).rawPayload).toBe(raw);
  });

  it("survives a shapeless payload", async () => {
    const event = await adapter.processWebhook({}, "");
    expect(event.eventType).toBe("unknown");
    expect(event.reference).toBe("");
  });
});

describe("checkProviderHealth", () => {
  it("proves the whole auth chain with an authenticated read", async () => {
    request.mockResolvedValueOnce({ id: "bus_1", name: "PulsePay" });
    const health = await adapter.checkProviderHealth();
    expect(request).toHaveBeenCalledWith("GET", "/business");
    expect(health.healthy).toBe(true);
    expect(health.message).toBe("sandbox");
  });

  it("reports unhealthy with the reason when the call fails", async () => {
    request.mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
    const health = await adapter.checkProviderHealth();
    expect(health.healthy).toBe(false);
    expect(health.message).toContain("ECONNREFUSED");
  });

  it("reports unconfigured without calling out", async () => {
    delete process.env.SWERV_BUSINESS_ID;
    delete process.env.SWERV_SECRET_KEY;
    const health = await adapter.checkProviderHealth();
    expect(health.healthy).toBe(false);
    expect(health.message).toContain("not configured");
    expect(request).not.toHaveBeenCalled();
  });
});

describe("the USD card product", () => {
  beforeEach(() => {
    delete process.env.SWERV_USD_CARD_ISSUER;
    delete process.env.SWERV_USD_CARD_TYPE;
  });

  it("defaults to the contracted programme — Mastercard — with no variables set", async () => {
    request
      .mockResolvedValueOnce({ card_id: "c1" })
      .mockResolvedValueOnce(swervCard({ id: "c1" }));
    await createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" });
    expect(request.mock.calls[0][2]).toMatchObject({ issuer: "MASTERCARD", type: "LITE" });
  });

  it("derives LITE from MASTERCARD, so setting the issuer alone cannot break issuance", async () => {
    process.env.SWERV_USD_CARD_ISSUER = "MASTERCARD";
    request
      .mockResolvedValueOnce({ card_id: "c2" })
      .mockResolvedValueOnce(swervCard({ id: "c2" }));
    await createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" });
    expect(request.mock.calls[0][2]).toMatchObject({ issuer: "MASTERCARD", type: "LITE" });
  });

  it("still honours an explicit type where the issuer allows a choice", async () => {
    process.env.SWERV_USD_CARD_ISSUER = "VISA";
    request
      .mockResolvedValueOnce({ card_id: "c3" })
      .mockResolvedValueOnce(swervCard({ id: "c3" }));
    await createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" });
    expect(request.mock.calls[0][2]).toMatchObject({ issuer: "VISA", type: "DEFAULT" });
  });

  it("still refuses a pairing that is genuinely illegal", async () => {
    process.env.SWERV_USD_CARD_ISSUER = "MASTERCARD";
    process.env.SWERV_USD_CARD_TYPE = "DEFAULT";
    await expect(
      createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" }),
    ).rejects.toThrow(/MASTERCARD supports: LITE/);
  });

  it("ignores an unrecognised type rather than sending it", async () => {
    process.env.SWERV_USD_CARD_TYPE = "PLATINUM";
    request
      .mockResolvedValueOnce({ card_id: "c4" })
      .mockResolvedValueOnce(swervCard({ id: "c4" }));
    await createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" });
    expect(request.mock.calls[0][2]).toMatchObject({ issuer: "MASTERCARD", type: "LITE" });
  });
});

describe("Swerv's tier is a word, not a number", () => {
  it("reads the value their live sandbox actually returns", async () => {
    expect(parseSwervTier("TWO")).toBe(2);
  });

  it.each([
    ["FULL", 2],
    ["FULL_KYC", 2],
    ["ONE", 1],
    ["TWO", 2],
    ["THREE", 3],
    ["two", 2],
    ["  Two  ", 2],
    ["TIER_TWO", 2],
    ["tier-three", 3],
    ["tier two", 2],
    ["ZERO", 0],
  ])("reads %o as %i", (raw, expected) => {
    expect(parseSwervTier(raw)).toBe(expected);
  });

  it("still reads digits, so a future numeric change keeps working", () => {
    expect(parseSwervTier("2")).toBe(2);
    expect(parseSwervTier("tier-2")).toBe(2);
    expect(parseSwervTier("TIER_2")).toBe(2);
  });

  it.each([[""], ["   "], [null], [undefined], ["PLATINUM"], ["N/A"]])(
    "is undefined for %o rather than guessing",
    (raw) => {
      expect(parseSwervTier(raw as never)).toBeUndefined();
    },
  );

  it("does not match a word inside another word", () => {
    expect(parseSwervTier("MONEY")).toBeUndefined();
  });

  it("makes an APPROVED / FULL customer card-eligible end to end", async () => {
    request.mockResolvedValueOnce({
      id: "cus_1",
      first_name: "Godson",
      last_name: "Chukwuemeka",
      status: "APPROVED",
      tier: "FULL",
      is_blacklisted: false,
    });
    const customer = await adapter.getCustomer("cus_1");
    expect(customer.cardEligible).toBe(true);
  });

  it("treats an approved tier ONE customer as card-ready (naira); USD is gated per currency", async () => {
    request.mockResolvedValueOnce({ id: "cus_1", status: "APPROVED", tier: "ONE" });
    expect((await adapter.getCustomer("cus_1")).cardEligible).toBe(true);
  });

  it("keeps a PENDING tier ONE customer unknown", async () => {
    request.mockResolvedValueOnce({ id: "cus_1", status: "PENDING", tier: "ONE" });
    expect((await adapter.getCustomer("cus_1")).cardEligible).toBeUndefined();
  });

  it("still refuses a blacklisted customer whatever the tier says", async () => {
    request.mockResolvedValueOnce({ id: "cus_1", status: "APPROVED", tier: "TWO", is_blacklisted: true });
    expect((await adapter.getCustomer("cus_1")).cardEligible).toBe(false);
  });
});

describe("fundVirtualCard confirms a PROCESSING funding from the card ledger", () => {
  beforeEach(() => {
    process.env.SWERV_ALLOW_MONEY_MOVEMENT = "true";
  });

  const fundProcessing = (over: Record<string, unknown> = {}) => ({
    message: "Card funding is processing",
    transaction: {
      id: "txn_1",
      reference: "ref_1",
      status: "PROCESSING",
      category: "FUNDING",
      type: "CREDIT",
      ...over,
    },
  });

  const CARD_ROW = { id: "card_123456789", status: "active", currency: "USD", balance: 10 };

  it("keeps the real schedule short and bounded", () => {
    const total = REAL_DELAYS.reduce((a, b) => a + b, 0);
    expect(REAL_DELAYS.length).toBeLessThanOrEqual(3);
    expect(total).toBeLessThanOrEqual(5_000);
    expect(REAL_DELAYS[0]).toBeGreaterThan(0);
  });

  it("returns a settled receipt once the ledger shows the funding COMPLETED", async () => {
    request
      .mockResolvedValueOnce(fundProcessing())
      .mockResolvedValueOnce([{ id: "txn_1", status: "COMPLETED", category: "FUNDING" }])
      .mockResolvedValue(CARD_ROW);

    const receipt = await adapter.fundVirtualCard("card_123456789", 10, "USD");
    expect(receipt.providerStatus).toBe("COMPLETED");
  });

  it("reads the ledger, not the fund endpoint again — a retry would double-fund", async () => {
    request
      .mockResolvedValueOnce(fundProcessing())
      .mockResolvedValueOnce([{ id: "txn_1", status: "COMPLETED" }])
      .mockResolvedValue(CARD_ROW);

    await adapter.fundVirtualCard("card_123456789", 10, "USD");

    const fundCalls = request.mock.calls.filter(
      (c) => String(c[0]).toUpperCase() === "POST" && String(c[1]).includes("/fund"),
    );
    expect(fundCalls).toHaveLength(1);
    const ledgerCalls = request.mock.calls.filter(
      (c) => String(c[0]).toUpperCase() === "GET" && String(c[1]).includes("/transactions"),
    );
    expect(ledgerCalls.length).toBeGreaterThanOrEqual(1);
  });

  it("retries the ledger read, because settlement takes a moment", async () => {
    request
      .mockResolvedValueOnce(fundProcessing())
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "txn_1", status: "PROCESSING" }])
      .mockResolvedValueOnce([{ id: "txn_1", status: "COMPLETED" }])
      .mockResolvedValue(CARD_ROW);

    const receipt = await adapter.fundVirtualCard("card_123456789", 10, "USD");
    expect(receipt.providerStatus).toBe("COMPLETED");
  });

  it("stays INDETERMINATE when the ledger never confirms — the 202 path is preserved", async () => {
    request
      .mockResolvedValueOnce(fundProcessing())
      .mockResolvedValue([{ id: "txn_1", status: "PROCESSING" }]);

    const err = await adapter.fundVirtualCard("card_123456789", 10, "USD").catch((e) => e);
    expect(err).toBeInstanceOf(SwervFundNotSettledError);
    expect((err as SwervFundNotSettledError).isDefiniteFailure).toBe(false);
  });

  it("does NOT become a definite failure when the ledger reports DECLINED", async () => {
    request
      .mockResolvedValueOnce(fundProcessing())
      .mockResolvedValue([{ id: "txn_1", status: "DECLINED" }]);

    const err = await adapter.fundVirtualCard("card_123456789", 10, "USD").catch((e) => e);
    expect(err).toBeInstanceOf(SwervFundNotSettledError);
    expect(fundingDefinitelyFailed(err)).toBe(false);
  });

  it("does not attempt a confirmation at all when the response carried no identifier", async () => {
    request.mockResolvedValueOnce({ message: "Card funding is processing" });
    await adapter.fundVirtualCard("card_123456789", 10, "USD").catch(() => {});
    expect(
      request.mock.calls.filter((c) => String(c[1]).includes("/transactions")),
    ).toHaveLength(0);
  });

  it("survives a ledger read that throws — failing to ask is not a statement about the money", async () => {
    request
      .mockResolvedValueOnce(fundProcessing())
      .mockRejectedValue(new Error("socket hang up"));

    const err = await adapter.fundVirtualCard("card_123456789", 10, "USD").catch((e) => e);
    expect(err).toBeInstanceOf(SwervFundNotSettledError);
    expect(fundingDefinitelyFailed(err)).toBe(false);
  });

  it("never tries to confirm an explicit terminal refusal", async () => {
    request.mockResolvedValueOnce(fundProcessing({ status: "FAILED" }));
    const err = await adapter.fundVirtualCard("card_123456789", 10, "USD").catch((e) => e);
    expect(fundingDefinitelyFailed(err)).toBe(true);
    expect(
      request.mock.calls.filter((c) => String(c[1]).includes("/transactions")),
    ).toHaveLength(0);
  });
});


describe("findCustomerByExactMatch", () => {
  const profile = {
    firstName: " Jane ",
    lastName: "DOE",
    email: "JANE@EXAMPLE.COM ",
    phone: "08012345678",
  };

  it("returns only a unique exact normalized customer match", async () => {
    request.mockResolvedValueOnce([
      {
        id: "cus_match",
        first_name: "jane",
        last_name: " Doe ",
        email: "jane@example.com",
        phone_number: "+2348012345678",
        status: "PENDING",
      },
    ]);

    await expect(adapter.findCustomerByExactMatch(profile)).resolves.toMatchObject({
      customerId: "cus_match",
      firstName: "jane",
      lastName: " Doe ",
      email: "jane@example.com",
    });
    expect(request).toHaveBeenCalledWith("GET", "/customers");
  });

  it.each([
    ["email", { email: "other@example.com" }],
    ["first name", { first_name: "Janet" }],
    ["last name", { last_name: "Smith" }],
    ["reported phone", { phone_number: "+2348099999999" }],
  ])("returns null for a mismatched %s without exposing the candidate", async (_field, patch) => {
    request.mockResolvedValueOnce([
      {
        id: "cus_not_selected",
        first_name: "Jane",
        last_name: "Doe",
        email: "jane@example.com",
        phone_number: "+2348012345678",
        ...patch,
      },
    ]);

    await expect(adapter.findCustomerByExactMatch(profile)).resolves.toBeNull();
  });

  it("returns null when the only otherwise matching customer omits phone evidence", async () => {
    request.mockResolvedValueOnce([
      { id: "cus_partial", first_name: "Jane", last_name: "Doe", email: "jane@example.com" },
    ]);

    await expect(adapter.findCustomerByExactMatch(profile)).resolves.toBeNull();
  });

  it("returns null for duplicate matching records rather than selecting one", async () => {
    request.mockResolvedValueOnce([
      { id: "cus_a", first_name: "Jane", last_name: "Doe", email: "jane@example.com" },
      { id: "cus_b", first_name: "Jane", last_name: "Doe", email: "jane@example.com" },
    ]);

    await expect(adapter.findCustomerByExactMatch(profile)).resolves.toBeNull();
  });

  it("returns null for a blacklisted exact match", async () => {
    request.mockResolvedValueOnce([
      {
        id: "cus_blacklisted",
        first_name: "Jane",
        last_name: "Doe",
        email: "jane@example.com",
        phone_number: "+2348012345678",
        is_blacklisted: true,
      },
    ]);

    await expect(adapter.findCustomerByExactMatch(profile)).resolves.toBeNull();
  });

  it("never logs or leaks provider candidates when the collection request fails", async () => {
    const email = "jane@example.com";
    request.mockRejectedValueOnce(new Error(`provider returned candidate ${email}`));

    await expect(adapter.findCustomerByExactMatch({ ...profile, email })).resolves.toBeNull();
    const logged = [
      ...vi.mocked(console.log).mock.calls,
      ...vi.mocked(console.warn).mock.calls,
      ...vi.mocked(console.error).mock.calls,
    ].flat().join(" ");
    expect(logged).not.toContain(email);
  });
});
