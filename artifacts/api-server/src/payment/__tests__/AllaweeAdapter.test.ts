/**
 * AllaweeAdapter Tests
 *
 * Mocks server/allawee.ts to test the adapter's DTO mapping, mock-mode behaviour,
 * error classification, and merchant token management.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AllaweeAdapter } from "../adapters/AllaweeAdapter.js";
import { UnsupportedOperationError } from "../types/errors.js";

// ── Mock allawee.ts ────────────────────────────────────────────────────────────

vi.mock("../../allawee.js", () => ({
  allaweeEnabled: false, // default: no key → mock mode
  createCard: vi.fn(),
  getCard: vi.fn(),
  listCards: vi.fn(),
  freezeCard: vi.fn(),
  unfreezeCard: vi.fn(),
  terminateCard: vi.fn(),
  fundCard: vi.fn(),
  withdrawFromCard: vi.fn(),
  getCardTransactions: vi.fn(),
  createCustomer: vi.fn(),
  verifyCustomerAddress: vi.fn(),
  getCustomer: vi.fn(),
  terminateCustomerCards: vi.fn(),
  listMerchantTokens: vi.fn(),
  revokeMerchantToken: vi.fn(),
}));

import * as allawee from "../../allawee.js";

// ── Mock-mode tests (no ALLAWEE_API_KEY or test key) ─────────────────────────

describe("AllaweeAdapter — MOCK MODE (ALLOW_MOCK_CARDS=true)", () => {
  const adapter = new AllaweeAdapter();

  beforeEach(() => {
    // Mock issuance is now gated solely on ALLOW_MOCK_CARDS. It used to be
    // inferred from a missing/non-live API key, which meant a misconfigured
    // production deploy would quietly hand out fabricated cards — so the opt-in
    // is explicit and has to be set here.
    delete process.env.ALLAWEE_API_KEY;
    process.env.ALLOW_MOCK_CARDS = "true";
    vi.clearAllMocks();
  });

  afterEach(() => {
    delete process.env.ALLOW_MOCK_CARDS;
  });

  it("createVirtualCard returns a mock card with correct structure", async () => {
    const card = await adapter.createVirtualCard({
      userId: "user-001",
      currency: "USD",
      nameOnCard: "JANE DOE",
    });

    expect(card.isMock).toBe(true);
    expect(card.cardId).toMatch(/^MOCK-USD-/);
    expect(card.maskedNumber).toMatch(/^•{4} •{4} •{4} \d{4}$/);
    expect(card.fullCardNumber).toBeDefined();
    expect(card.cvv).toHaveLength(3);
    expect(card.currency).toBe("USD");
    expect(card.status).toBe("active");
    // Should NOT call real Allawee
    expect(allawee.createCard).not.toHaveBeenCalled();
  });

  it("mocks an NGN card only because the opt-in is set", async () => {
    const card = await adapter.createVirtualCard({
      userId: "user-001",
      currency: "NGN",
      nameOnCard: "JANE DOE",
    });

    expect(card.isMock).toBe(true);
    expect(card.currency).toBe("NGN");
    expect(card.cardType).toBe("VERVE");
  });

  it("does NOT mock an NGN card once the opt-in is removed", async () => {
    // Inverted deliberately. This previously asserted that NGN cards are "always
    // mocked, even with a live key" — which was true, and was the bug: no NGN
    // virtual card had ever been real, while customers were shown a PAN and CVV
    // for it. Locking in the corrected behaviour so it cannot regress.
    delete process.env.ALLOW_MOCK_CARDS;
    process.env.ALLAWEE_API_KEY = "live_key_abc123";
    vi.mocked(allawee.createCard).mockRejectedValueOnce(new Error("Allawee 503"));

    await expect(
      adapter.createVirtualCard({ userId: "user-001", currency: "NGN", nameOnCard: "JANE DOE" }),
    ).rejects.toThrow();

    // It attempted a real issuance rather than fabricating one.
    expect(allawee.createCard).toHaveBeenCalledOnce();
    delete process.env.ALLAWEE_API_KEY;
  });

  it("freezeVirtualCard returns frozen status without calling Allawee", async () => {
    const result = await adapter.freezeVirtualCard("MOCK-USD-001");
    expect(result.status).toBe("frozen");
    expect(allawee.freezeCard).not.toHaveBeenCalled();
  });

  it("unfreezeVirtualCard returns active status without calling Allawee", async () => {
    const result = await adapter.unfreezeVirtualCard("MOCK-USD-001");
    expect(result.status).toBe("active");
    expect(allawee.unfreezeCard).not.toHaveBeenCalled();
  });

  it("terminateVirtualCard resolves immediately without calling Allawee", async () => {
    await expect(adapter.terminateVirtualCard("MOCK-USD-001")).resolves.toBeUndefined();
    expect(allawee.terminateCard).not.toHaveBeenCalled();
  });

  it("getCardTransactions returns empty array for mock cards", async () => {
    const txs = await adapter.getCardTransactions("MOCK-USD-001");
    expect(txs).toEqual([]);
    expect(allawee.getCardTransactions).not.toHaveBeenCalled();
  });

  /*
   * These two tests used to assert the opposite: that a mock card returns a list of
   * merchant tokens, and that revoking one reports success.
   *
   * That behaviour was the reported bug. `MOCK_MERCHANT_TOKENS` was a hardcoded
   * Netflix / Spotify / ChatGPT Plus array, and because `isMockCard()` also
   * returned true for any card id beginning "MOCK-" or "PENDING-" — with no
   * environment gate at all — real customers opening Connected Subscriptions on
   * their own card were shown three subscriptions they had never signed up for,
   * each with a Revoke button that only mutated an in-memory Set and forgot it on
   * the next deploy.
   *
   * So the assertions are inverted deliberately. There is no honest list of
   * merchants for a card that cannot be charged, and a revocation that did not
   * reach the issuer must never be reported as one.
   */
  it("listMerchantTokens returns nothing for a mock card — it invents no subscriptions", async () => {
    const tokens = await adapter.listMerchantTokens("MOCK-USD-001");
    expect(tokens).toEqual([]);
    expect(allawee.listMerchantTokens).not.toHaveBeenCalled();
  });

  it("never fabricates a well-known merchant name", async () => {
    const tokens = await adapter.listMerchantTokens("MOCK-USD-001");
    const names = tokens.map((t) => t.merchantName);
    expect(names).not.toContain("Netflix");
    expect(names).not.toContain("Spotify");
    expect(names).not.toContain("ChatGPT Plus");
  });
});

/*
 * The prefix branch, tested on its own.
 *
 * `MOCK-` / `PENDING-` ids are cards that exist in our database but not at the
 * issuer. They used to take the fabricating branch in EVERY environment, flags
 * off, production included — which is how a fabricated funding confirmation could
 * be returned for a real customer's real wallet debit. They must now refuse.
 */
describe("AllaweeAdapter — un-issued cards refuse rather than fabricate (live mode)", () => {
  let adapter: AllaweeAdapter;

  beforeEach(() => {
    vi.clearAllMocks();
    // Live mode: a real key, and mock issuance explicitly OFF. This is the
    // production-shaped configuration in which the prefix branch used to fire.
    process.env.ALLAWEE_API_KEY = "live_test_key";
    delete process.env.ALLOW_MOCK_CARDS;
    adapter = new AllaweeAdapter();
  });

  afterEach(() => {
    delete process.env.ALLAWEE_API_KEY;
  });

  const cardId = "MOCK-USD-001";

  it("refuses to report a funding confirmation", async () => {
    await expect(adapter.fundVirtualCard(cardId, 10)).rejects.toMatchObject({
      code: "CARD_NOT_ISSUED",
    });
    expect(allawee.fundCard).not.toHaveBeenCalled();
  });

  it("refuses to report the card as frozen", async () => {
    await expect(adapter.freezeVirtualCard(cardId)).rejects.toMatchObject({
      code: "CARD_NOT_ISSUED",
    });
    expect(allawee.freezeCard).not.toHaveBeenCalled();
  });

  it("refuses to list merchant tokens", async () => {
    await expect(adapter.listMerchantTokens(cardId)).rejects.toMatchObject({
      code: "CARD_NOT_ISSUED",
    });
  });

  it("refuses to report a revocation", async () => {
    await expect(adapter.revokeMerchantToken(cardId, "tok_netflix_001")).rejects.toMatchObject({
      code: "CARD_NOT_ISSUED",
    });
    expect(allawee.revokeMerchantToken).not.toHaveBeenCalled();
  });

  it("still allows termination, so a dead card can be removed", async () => {
    // The one exception: nothing to send upstream genuinely means success here, and
    // refusing would trap the card in the customer's list with no way to delete it.
    await expect(adapter.terminateVirtualCard(cardId)).resolves.toBeUndefined();
    expect(allawee.terminateCard).not.toHaveBeenCalled();
  });
});

// ── Live-mode tests (with live_ key) ─────────────────────────────────────────

describe("AllaweeAdapter — LIVE MODE (live_ key present)", () => {
  let adapter: AllaweeAdapter;

  beforeEach(() => {
    process.env.ALLAWEE_API_KEY = "live_key_abc123";
    process.env.ALLAWEE_BASE_URL = "https://api.allawee.com";
    // Re-create adapter so config is picked up
    adapter = new AllaweeAdapter();
    vi.clearAllMocks();
  });

  afterEach(() => {
    delete process.env.ALLAWEE_API_KEY;
  });

  it("createVirtualCard calls allawee.createCard for USD cards", async () => {
    vi.mocked(allawee.createCard).mockResolvedValueOnce({
      id: "allawee-card-001",
      cardNumber: "•••• •••• •••• 1234",
      expiryMonth: "12",
      expiryYear: "2028",
      currency: "USD",
      balance: 0,
      status: "active",
      cardType: "MASTERCARD",
      createdAt: new Date().toISOString(),
    });

    const card = await adapter.createVirtualCard({
      userId: "user-001",
      currency: "USD",
      nameOnCard: "JANE DOE",
    });

    expect(allawee.createCard).toHaveBeenCalledOnce();
    expect(card.isMock).toBe(false);
    expect(card.cardId).toBe("allawee-card-001");
    expect(card.maskedNumber).toBe("•••• •••• •••• 1234");
  });

  it("surfaces the issuer error instead of fabricating a card", async () => {
    // Inverted deliberately. This used to assert that a failed issuance "falls
    // back" to a mock card — the single most dangerous behaviour in the card
    // path: the customer is shown a PAN, expiry and CVV belonging to no card at
    // any issuer, and every payment silently declines with nothing to explain
    // why. Making the old assertion pass again would reintroduce that, so the
    // test now pins the opposite guarantee.
    vi.mocked(allawee.createCard).mockRejectedValueOnce(new Error("Allawee 503"));

    await expect(
      adapter.createVirtualCard({ userId: "user-001", currency: "USD", nameOnCard: "JANE DOE" }),
    ).rejects.toThrow(/Allawee 503|card/i);
  });

  it("freezeVirtualCard calls allawee.freezeCard for live card IDs", async () => {
    vi.mocked(allawee.freezeCard).mockResolvedValueOnce({
      id: "allawee-card-001",
      cardNumber: "•••• •••• •••• 1234",
      expiryMonth: "12",
      expiryYear: "2028",
      currency: "USD",
      balance: 0,
      status: "frozen",
      cardType: "MASTERCARD",
      createdAt: new Date().toISOString(),
    });

    const result = await adapter.freezeVirtualCard("allawee-card-001");
    expect(allawee.freezeCard).toHaveBeenCalledWith("allawee-card-001");
    expect(result.status).toBe("frozen");
  });

  it("unfreezeVirtualCard calls allawee.unblockCard for live card IDs", async () => {
    vi.mocked(allawee.unfreezeCard).mockResolvedValueOnce({
      id: "allawee-card-001",
      cardNumber: "•••• •••• •••• 1234",
      expiryMonth: "12",
      expiryYear: "2028",
      currency: "USD",
      balance: 0,
      status: "active",
      cardType: "MASTERCARD",
      createdAt: new Date().toISOString(),
    });

    const result = await adapter.unfreezeVirtualCard("allawee-card-001");
    expect(allawee.unfreezeCard).toHaveBeenCalledWith("allawee-card-001");
    expect(result.status).toBe("active");
  });

  /*
   * Termination is the single most consequential card operation: it is
   * irreversible at the issuer and there is no reactivate endpoint. The whole
   * lifecycle design rests on the claim that we never record "terminated"
   * locally unless the provider actually terminated the card — yet nothing
   * asserted the provider is contacted at all. These two tests pin that.
   */
  it("terminateVirtualCard reaches the provider for live card IDs", async () => {
    vi.mocked(allawee.terminateCard).mockResolvedValueOnce(undefined as any);

    await adapter.terminateVirtualCard("allawee-card-001");

    expect(allawee.terminateCard).toHaveBeenCalledOnce();
    expect(allawee.terminateCard).toHaveBeenCalledWith("allawee-card-001");
  });

  it("terminateVirtualCard propagates an issuer failure instead of reporting success", async () => {
    // If this ever swallows the error, the route above it will write
    // status:"terminated" for a card the issuer still considers live — the exact
    // divergence the lifecycle is designed to prevent.
    vi.mocked(allawee.terminateCard).mockRejectedValueOnce(new Error("Allawee 502"));

    await expect(adapter.terminateVirtualCard("allawee-card-001")).rejects.toThrow(/502|terminate/i);
  });

  it("createCustomer maps AllaweeCustomer to CustomerDTO", async () => {
    vi.mocked(allawee.createCustomer).mockResolvedValueOnce({
      id: "allawee-customer-001",
      firstName: "Jane",
      lastName: "Doe",
      email: "jane@example.com",
      status: "APPROVED",
    });

    const result = await adapter.createCustomer({
      firstName: "Jane",
      lastName: "Doe",
      email: "jane@example.com",
      bvn: "12345678901",
      dateOfBirth: "1990-01-15",
      phone: "08031234567",
    });

    expect(result.customerId).toBe("allawee-customer-001");
    expect(result.status).toBe("APPROVED");
    expect(result.firstName).toBe("Jane");
  });

  it("getCardTransactions maps raw Allawee tx data to CardTransactionDTO[]", async () => {
    vi.mocked(allawee.getCardTransactions).mockResolvedValueOnce([
      {
        id: "tx-001",
        type: "debit",
        amount: 9.99,
        currency: "USD",
        description: "Netflix subscription",
        merchantName: "Netflix",
        date: "2024-01-15T10:00:00.000Z",
        status: "completed",
      },
    ]);

    const txs = await adapter.getCardTransactions("allawee-card-001");
    expect(txs).toHaveLength(1);
    expect(txs[0].amount).toBe(9.99);
    expect(txs[0].currency).toBe("USD");
    expect(txs[0].merchantName).toBe("Netflix");
  });

  it("listMerchantTokens calls allawee.listMerchantTokens for live card IDs", async () => {
    vi.mocked(allawee.listMerchantTokens).mockResolvedValueOnce([
      {
        id: "tok_netflix_001",
        merchantName: "Netflix",
        merchantId: "netflix.com",
        category: "Entertainment",
        lastChargeDate: "2024-01-10T00:00:00.000Z",
        lastChargeAmount: 7.99,
        currency: "USD",
        status: "active",
        createdAt: "2023-10-15T00:00:00.000Z",
      },
    ]);

    const tokens = await adapter.listMerchantTokens("allawee-card-001");
    expect(allawee.listMerchantTokens).toHaveBeenCalledWith("allawee-card-001");
    expect(tokens).toHaveLength(1);
    expect(tokens[0].merchantName).toBe("Netflix");
  });
});

// ── Unsupported operations ────────────────────────────────────────────────────

describe("AllaweeAdapter — unsupported operations", () => {
  const adapter = new AllaweeAdapter();

  const unsupportedMethods = [
    ["createVirtualAccount", {}],
    ["getVirtualAccount", "ref-001"],
    ["verifyBvn", {}],
    ["verifyNin", "nin123"],
    ["getBanks"],
    ["verifyBankAccount", "0123", "058"],
    ["disburseFunds", {}],
    ["getDisbursementStatus", "ref"],
    ["verifyTransaction", "trx"],
    ["initializeCardPayment", {}],
    ["verifyCardPayment", "ref"],
    ["processWebhook", {}, "sig"],
  ] as const;

  for (const [method, ...args] of unsupportedMethods) {
    it(`throws UnsupportedOperationError for ${method}`, async () => {
      await expect((adapter as any)[method](...args)).rejects.toThrow(UnsupportedOperationError);
    });
  }
});
