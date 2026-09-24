process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { PaymentProviderFactory } from "../../payment/PaymentProviderFactory.js";
import { MockPaymentProvider } from "../../payment/__tests__/mocks/MockPaymentProvider.js";

const cardAdapter = await import("../../card_provider_adapter.js");

let swervMock: MockPaymentProvider;
let psbMock: MockPaymentProvider;
const ORIGINAL_FLAG = process.env.NGN_CARDS_VIA_9PSB;

beforeEach(() => {
  swervMock = new MockPaymentProvider("swerv");
  psbMock = new MockPaymentProvider("psb");
  PaymentProviderFactory.override("swerv", swervMock);
  PaymentProviderFactory.override("psb", psbMock);
});

afterEach(() => {
  PaymentProviderFactory.reset();
  if (ORIGINAL_FLAG === undefined) delete process.env.NGN_CARDS_VIA_9PSB;
  else process.env.NGN_CARDS_VIA_9PSB = ORIGINAL_FLAG;
});

describe("createCard", () => {
  it("USD always creates at the USD issuer, regardless of the NGN flag", async () => {
    process.env.NGN_CARDS_VIA_9PSB = "true";
    swervMock.setResponse("createVirtualCard", {
      cardId: "USD-1", maskedNumber: "•••1", expiryMonth: "12", expiryYear: "2030",
      cardType: "MASTERCARD", currency: "USD", balance: 0, status: "active", nameOnCard: "A B",
    });
    await cardAdapter.createCard({ userId: "u1", currency: "USD", nameOnCard: "A B" });
    expect(swervMock.calls("createVirtualCard")).toHaveLength(1);
    expect(psbMock.calls("createVirtualCard")).toHaveLength(0);
  });

  it("NGN resolves to Swerv, which now holds the Verve contract", async () => {
    delete process.env.NGN_CARDS_VIA_9PSB;
    swervMock.setResponse("createVirtualCard", {
      cardId: "NGN-1", maskedNumber: "•••1", expiryMonth: "12", expiryYear: "2030",
      cardType: "VERVE", currency: "NGN", balance: 0, status: "active", nameOnCard: "A B",
    });
    await cardAdapter.createCard({ userId: "u1", currency: "NGN", nameOnCard: "A B" });
    expect(swervMock.calls("createVirtualCard")).toHaveLength(1);
    expect(psbMock.calls("createVirtualCard")).toHaveLength(0);
  });

  it("NGN creates at 9PSB once the flag is set", async () => {
    process.env.NGN_CARDS_VIA_9PSB = "true";
    psbMock.setResponse("createVirtualCard", {
      cardId: "NGN-2", maskedNumber: "•••2", expiryMonth: "12", expiryYear: "2030",
      cardType: "VERVE", currency: "NGN", balance: 0, status: "active", nameOnCard: "A B",
    });
    await cardAdapter.createCard({ userId: "u1", currency: "NGN", nameOnCard: "A B" });
    expect(psbMock.calls("createVirtualCard")).toHaveLength(1);
    expect(swervMock.calls("createVirtualCard")).toHaveLength(0);
  });
});

describe("freezeCard / unfreezeCard / terminateCard / getCard", () => {
  it("route by the CARD'S currency argument, not a global default", async () => {
    process.env.NGN_CARDS_VIA_9PSB = "true";

    swervMock.setResponse("freezeVirtualCard", { cardId: "USD-1", status: "frozen" });
    psbMock.setResponse("freezeVirtualCard", { cardId: "NGN-1", status: "frozen" });

    await cardAdapter.freezeCard("USD-1", "USD");
    await cardAdapter.freezeCard("NGN-1", "NGN");

    expect(swervMock.calls("freezeVirtualCard")).toHaveLength(1);
    expect(swervMock.calls("freezeVirtualCard")[0].args[0]).toBe("USD-1");
    expect(psbMock.calls("freezeVirtualCard")).toHaveLength(1);
    expect(psbMock.calls("freezeVirtualCard")[0].args[0]).toBe("NGN-1");
  });

  it("getCard resolves per-currency and never crosses providers", async () => {
    process.env.NGN_CARDS_VIA_9PSB = "true";
    swervMock.setResponse("getVirtualCard", { cardId: "USD-1", cvv: "111", status: "active" });
    psbMock.setResponse("getVirtualCard", { cardId: "NGN-1", cvv: "222", status: "active" });

    const usd = await cardAdapter.getCard("USD-1", "USD");
    const ngn = await cardAdapter.getCard("NGN-1", "NGN");

    expect(usd?.cvv).toBe("111");
    expect(ngn?.cvv).toBe("222");
  });
});

describe("fundCardUsdAtIssuer", () => {
  it("always calls the USD issuer, unaffected by the NGN routing flag", async () => {
    process.env.NGN_CARDS_VIA_9PSB = "true";
    swervMock.setResponse("fundVirtualCard", { cardId: "USD-1" });
    await cardAdapter.fundCardUsdAtIssuer({ cardId: "USD-1", amountUsd: 10 });
    expect(swervMock.calls("fundVirtualCard")).toHaveLength(1);
    expect(psbMock.calls("fundVirtualCard")).toHaveLength(0);
  });
});

describe("withdrawFromCard", () => {
  it("USD calls the issuer's withdrawFromVirtualCard", async () => {
    swervMock.setResponse("withdrawFromVirtualCard", { cardId: "USD-1" });
    await cardAdapter.withdrawFromCard({ cardId: "USD-1", currency: "USD", amount: 5 });
    expect(swervMock.calls("withdrawFromVirtualCard")).toHaveLength(1);
  });

  it("NGN now DOES call its issuer, and routes to the one that holds the card", async () => {
    process.env.NGN_CARDS_VIA_9PSB = "true";
    psbMock.setResponse("withdrawFromVirtualCard", { providerTransactionId: "t1", providerReference: "r1" });
    await cardAdapter.withdrawFromCard({ cardId: "NGN-1", currency: "NGN", amount: 5000 });
    expect(psbMock.calls("withdrawFromVirtualCard")).toHaveLength(1);
    expect(swervMock.calls("withdrawFromVirtualCard")).toHaveLength(0);
  });
});

describe("getMerchantTokens / revokeMerchantToken", () => {
  it("route by currency", async () => {
    process.env.NGN_CARDS_VIA_9PSB = "true";
    swervMock.setResponse("listMerchantTokens", []);
    psbMock.setResponse("listMerchantTokens", []);
    await cardAdapter.getMerchantTokens("USD-1", "USD");
    await cardAdapter.getMerchantTokens("NGN-1", "NGN");
    expect(swervMock.calls("listMerchantTokens")).toHaveLength(1);
    expect(psbMock.calls("listMerchantTokens")).toHaveLength(1);

    swervMock.setResponse("revokeMerchantToken", { success: true, merchantName: "X" });
    psbMock.setResponse("revokeMerchantToken", { success: true, merchantName: "Y" });
    await cardAdapter.revokeMerchantToken("USD-1", "tok1", "USD");
    await cardAdapter.revokeMerchantToken("NGN-1", "tok2", "NGN");
    expect(swervMock.calls("revokeMerchantToken")).toHaveLength(1);
    expect(psbMock.calls("revokeMerchantToken")).toHaveLength(1);
  });
});

describe("issuer pinning overrides currency routing", () => {
  beforeEach(() => {
    process.env.PROVIDER_CARD_ISSUING_USD = "swerv";
  });

  afterEach(() => {
    delete process.env.PROVIDER_CARD_ISSUING_USD;
  });

  it("freezes a card recorded against 9PSB at 9PSB even though USD routes to Swerv", async () => {
    psbMock.setResponse("freezeVirtualCard", { cardId: "other-issuer-usd", status: "frozen" });

    await cardAdapter.freezeCard("other-issuer-usd", "USD", "psb");

    expect(psbMock.calls("freezeVirtualCard")).toHaveLength(1);
    expect(swervMock.calls("freezeVirtualCard")).toHaveLength(0);
  });

  it("freezes a Swerv card at Swerv", async () => {
    swervMock.setResponse("freezeVirtualCard", { cardId: "new-usd", status: "frozen" });

    await cardAdapter.freezeCard("new-usd", "USD", "swerv");

    expect(swervMock.calls("freezeVirtualCard")).toHaveLength(1);
    expect(psbMock.calls("freezeVirtualCard")).toHaveLength(0);
  });

  it("sends unfreeze, terminate and read to the recorded issuer too", async () => {
    psbMock.setResponse("unfreezeVirtualCard", { cardId: "other-issuer-usd", status: "active" });
    psbMock.setResponse("terminateVirtualCard", null);
    psbMock.setResponse("getVirtualCard", {
      cardId: "other-issuer-usd", maskedNumber: "•••1", expiryMonth: "12", expiryYear: "2030",
      cardType: "MASTERCARD", currency: "USD", balance: 0, status: "active", nameOnCard: "A B",
    });

    await cardAdapter.unfreezeCard("other-issuer-usd", "USD", "psb");
    await cardAdapter.terminateCard("other-issuer-usd", "USD", "psb");
    await cardAdapter.getCard("other-issuer-usd", "USD", "psb");

    expect(psbMock.calls("unfreezeVirtualCard")).toHaveLength(1);
    expect(psbMock.calls("terminateVirtualCard")).toHaveLength(1);
    expect(psbMock.calls("getVirtualCard")).toHaveLength(1);
    expect(swervMock.calls("unfreezeVirtualCard")).toHaveLength(0);
  });

  it("routes a card estate split across two issuers to both, in one run", async () => {
    psbMock.setResponse("freezeVirtualCard", { cardId: "other-issuer-usd", status: "frozen" });
    swervMock.setResponse("freezeVirtualCard", { cardId: "new-usd", status: "frozen" });

    await cardAdapter.freezeCard("other-issuer-usd", "USD", "psb");
    await cardAdapter.freezeCard("new-usd", "USD", "swerv");

    expect(psbMock.calls("freezeVirtualCard")).toHaveLength(1);
    expect(swervMock.calls("freezeVirtualCard")).toHaveLength(1);
  });

  it("falls back to currency routing for a legacy row with no recorded issuer", async () => {
    swervMock.setResponse("freezeVirtualCard", { cardId: "unknown-origin", status: "frozen" });

    await cardAdapter.freezeCard("unknown-origin", "USD", null);

    expect(swervMock.calls("freezeVirtualCard")).toHaveLength(1);
  });

  it("accepts a recorded issuer whose casing or spacing differs", async () => {
    psbMock.setResponse("freezeVirtualCard", { cardId: "other-issuer-usd", status: "frozen" });

    await cardAdapter.freezeCard("other-issuer-usd", "USD", "  PSB  ");

    expect(psbMock.calls("freezeVirtualCard")).toHaveLength(1);
    expect(swervMock.calls("freezeVirtualCard")).toHaveLength(0);
  });
});

describe("an unresolvable recorded issuer", () => {
  beforeEach(() => {
    process.env.PROVIDER_CARD_ISSUING_USD = "swerv";
  });
  afterEach(() => {
    delete process.env.PROVIDER_CARD_ISSUING_USD;
  });

  const OPERATIONS: Array<[string, (issuer: string) => Promise<unknown>]> = [
    ["freezeCard", (i) => cardAdapter.freezeCard("held-elsewhere", "USD", i)],
    ["unfreezeCard", (i) => cardAdapter.unfreezeCard("held-elsewhere", "USD", i)],
    ["terminateCard", (i) => cardAdapter.terminateCard("held-elsewhere", "USD", i)],
    ["getCardTransactions", (i) => cardAdapter.getCardTransactions("held-elsewhere", "USD", i)],
  ];

  for (const [name, run] of OPERATIONS) {
    it(`${name} refuses rather than re-addressing the card`, async () => {
      swervMock.setResponse("freezeVirtualCard", { cardId: "held-elsewhere", status: "frozen" });
      swervMock.setResponse("unfreezeVirtualCard", { cardId: "held-elsewhere", status: "active" });
      swervMock.setResponse("terminateVirtualCard", null);
      swervMock.setResponse("getVirtualCard", {
        cardId: "held-elsewhere", maskedNumber: "•••9", expiryMonth: "12", expiryYear: "2030",
        cardType: "MASTERCARD", currency: "USD", balance: 0, status: "active", nameOnCard: "A B",
      });
      swervMock.setResponse("getCardTransactions", []);

      await expect(run("a-provider-we-removed")).rejects.toThrow(
        /no longer a provider PulsePay can reach/i,
      );

      expect(swervMock.calls("freezeVirtualCard")).toHaveLength(0);
      expect(swervMock.calls("unfreezeVirtualCard")).toHaveLength(0);
      expect(swervMock.calls("terminateVirtualCard")).toHaveLength(0);
      expect(swervMock.calls("getVirtualCard")).toHaveLength(0);
      expect(swervMock.calls("getCardTransactions")).toHaveLength(0);
    });
  }

  it("getCard degrades to null without reading a different issuer's card", async () => {
    swervMock.setResponse("getVirtualCard", {
      cardId: "held-elsewhere", maskedNumber: "•••9", expiryMonth: "12", expiryYear: "2030",
      cardType: "MASTERCARD", currency: "USD", balance: 0, status: "active", nameOnCard: "A B",
      cvv: "999",
    });

    const result = await cardAdapter.getCard("held-elsewhere", "USD", "a-provider-we-removed");

    expect(result).toBeNull();
    expect(swervMock.calls("getVirtualCard")).toHaveLength(0);
  });

  it("says the card was NOT re-addressed, because that is the question support will ask", async () => {
    const err = await cardAdapter
      .freezeCard("held-elsewhere", "USD", "a-provider-we-removed")
      .then(() => null)
      .catch((e: Error) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain("a-provider-we-removed");
    expect(err!.message).toMatch(/has NOT been re-addressed/);
  });

  it("still refuses a name that merely LOOKS like a registered one", async () => {
    swervMock.setResponse("freezeVirtualCard", { cardId: "typo-issuer", status: "frozen" });

    await expect(cardAdapter.freezeCard("typo-issuer", "USD", "swer")).rejects.toThrow(
      /no longer a provider PulsePay can reach/i,
    );
    expect(swervMock.calls("freezeVirtualCard")).toHaveLength(0);
  });
});

describe("issuer pinning on funding, withdrawal and merchant tokens", () => {
  beforeEach(() => {
    process.env.PROVIDER_CARD_ISSUING_USD = "swerv";
  });

  afterEach(() => {
    delete process.env.PROVIDER_CARD_ISSUING_USD;
  });

  it("funds a card recorded against another issuer at that issuer", async () => {
    psbMock.setResponse("fundVirtualCard", { cardId: "other-issuer-usd", status: "active" });

    await cardAdapter.fundCardUsdAtIssuer({
      cardId: "other-issuer-usd",
      amountUsd: 10,
      issuedBy: "psb",
    });

    expect(psbMock.calls("fundVirtualCard")).toHaveLength(1);
    expect(swervMock.calls("fundVirtualCard")).toHaveLength(0);
  });

  it("withdraws from a card at its recorded issuer", async () => {
    psbMock.setResponse("withdrawFromVirtualCard", { cardId: "other-issuer-usd", status: "active" });

    await cardAdapter.withdrawFromCard({
      cardId: "other-issuer-usd",
      currency: "USD",
      amount: 5,
      issuedBy: "psb",
    });

    expect(psbMock.calls("withdrawFromVirtualCard")).toHaveLength(1);
    expect(swervMock.calls("withdrawFromVirtualCard")).toHaveLength(0);
  });

  it("reads merchant tokens from the card's recorded issuer", async () => {
    psbMock.setResponse("listMerchantTokens", []);

    await cardAdapter.getMerchantTokens("other-issuer-usd", "USD", "psb");

    expect(psbMock.calls("listMerchantTokens")).toHaveLength(1);
    expect(swervMock.calls("listMerchantTokens")).toHaveLength(0);
  });

  it("revokes a merchant token at the card's recorded issuer", async () => {
    psbMock.setResponse("revokeMerchantToken", { success: true, merchantName: "Netflix" });

    await cardAdapter.revokeMerchantToken("other-issuer-usd", "tok_1", "USD", "psb");

    expect(psbMock.calls("revokeMerchantToken")).toHaveLength(1);
    expect(swervMock.calls("revokeMerchantToken")).toHaveLength(0);
  });

  it("reads transactions from the card's recorded issuer", async () => {
    psbMock.setResponse("getCardTransactions", []);

    await cardAdapter.getCardTransactions("other-issuer-usd", "USD", "psb");

    expect(psbMock.calls("getCardTransactions")).toHaveLength(1);
    expect(swervMock.calls("getCardTransactions")).toHaveLength(0);
  });

  it("sends a Swerv card's funding to Swerv", async () => {
    swervMock.setResponse("fundVirtualCard", { cardId: "new-usd", status: "active" });

    await cardAdapter.fundCardUsdAtIssuer({ cardId: "new-usd", amountUsd: 10, issuedBy: "swerv" });

    expect(swervMock.calls("fundVirtualCard")).toHaveLength(1);
    expect(psbMock.calls("fundVirtualCard")).toHaveLength(0);
  });

  it("still falls back to currency routing when no issuer is recorded", async () => {
    swervMock.setResponse("fundVirtualCard", { cardId: "legacy-null", status: "active" });

    await cardAdapter.fundCardUsdAtIssuer({ cardId: "legacy-null", amountUsd: 10 });

    expect(swervMock.calls("fundVirtualCard")).toHaveLength(1);
  });

  it("refuses to fund a card whose recorded issuer cannot be resolved", async () => {
    swervMock.setResponse("fundVirtualCard", { cardId: "held-elsewhere", status: "active" });

    await expect(
      cardAdapter.fundCardUsdAtIssuer({
        cardId: "held-elsewhere",
        amountUsd: 10,
        issuedBy: "a-provider-we-removed",
      }),
    ).rejects.toThrow(/no longer a provider PulsePay can reach/i);

    expect(swervMock.calls("fundVirtualCard")).toHaveLength(0);
  });

  it("pins an NGN withdrawal to the issuer recorded on the card", async () => {
    psbMock.setResponse("withdrawFromVirtualCard", { providerTransactionId: "t1", providerReference: "r1" });
    await cardAdapter.withdrawFromCard({
      cardId: "ngn-1",
      currency: "NGN",
      amount: 5000,
      issuedBy: "psb",
    });

    expect(psbMock.calls("withdrawFromVirtualCard")).toHaveLength(1);
    expect(swervMock.calls("withdrawFromVirtualCard")).toHaveLength(0);
  });
});

describe("getCard returns a constructed object, not the raw DTO", () => {
  it("exposes only the declared fields", async () => {
    psbMock.setResponse("getVirtualCard", {
      cardId: "usd-1",
      maskedNumber: "•••• •••• •••• 5678",
      fullCardNumber: "5412750112345678",
      cvv: "123",
      expiryMonth: "12",
      expiryYear: "2030",
      cardType: "MASTERCARD",
      currency: "USD",
      balance: 25,
      status: "active",
      nameOnCard: "A B",
      billingAddress: { street: "1603 Capitol Avenue", postalCode: "82001", country: "US" },
      isMock: false,
      providerRef: "prov-ref-1",
    });

    const card = await cardAdapter.getCard("usd-1", "USD", "psb");

    expect(Object.keys(card ?? {}).sort()).toEqual(
      [
        "balance",
        "billingAddress",
        "cardType",
        "cvv",
        "expiryMonth",
        "expiryYear",
        "fullCardNumber",
        "maskedNumber",
        "status",
      ].sort(),
    );
    expect(card).not.toHaveProperty("providerRef");
    expect(card).not.toHaveProperty("isMock");

    expect(card?.billingAddress).toEqual({
      street: "1603 Capitol Avenue",
      postalCode: "82001",
      country: "US",
    });
  });
});
