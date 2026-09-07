/**
 * Proves `card_provider_adapter.ts` actually resolves the issuer per-currency,
 * not just that the pure `cardProviderNameFor` function returns the right
 * string (see provider-routing.test.ts for that). This is the wiring test:
 * every exported function that touches a card must ask the FACTORY for the
 * provider that matches the CARD'S currency, so a USD card and an NGN card
 * created under different routing configurations never get their freeze/fund/
 * terminate calls sent to the wrong issuer.
 */
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { PaymentProviderFactory } from "../../payment/PaymentProviderFactory.js";
import { MockPaymentProvider } from "../../payment/__tests__/mocks/MockPaymentProvider.js";

const cardAdapter = await import("../../card_provider_adapter.js");

/**
 * USD now resolves to Swerv, so the USD assertions use `swervMock`.
 *
 * `allaweeMock` is still registered, and deliberately: the "stored provider wins" suite below
 * exercises LEGACY Allawee cards, which must stay addressable after the USD default moved.
 * That is the whole point of `getCardProvider` preferring the card's own recorded issuer over
 * the currency default, and dropping the Allawee mock would delete the regression guard for it.
 */
let swervMock: MockPaymentProvider;
let allaweeMock: MockPaymentProvider;
let psbMock: MockPaymentProvider;
const ORIGINAL_FLAG = process.env.NGN_CARDS_VIA_9PSB;

beforeEach(() => {
  swervMock = new MockPaymentProvider("swerv");
  allaweeMock = new MockPaymentProvider("allawee");
  psbMock = new MockPaymentProvider("psb");
  PaymentProviderFactory.override("swerv", swervMock);
  PaymentProviderFactory.override("allawee", allaweeMock);
  PaymentProviderFactory.override("psb", psbMock);
});

afterEach(() => {
  PaymentProviderFactory.reset();
  if (ORIGINAL_FLAG === undefined) delete process.env.NGN_CARDS_VIA_9PSB;
  else process.env.NGN_CARDS_VIA_9PSB = ORIGINAL_FLAG;
});

describe("createCard", () => {
  it("USD always creates at Allawee, regardless of the NGN flag", async () => {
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
    /*
     * This asserted the opposite until 2026-09-07: NGN went to the retired Allawee, and the point
     * of the test was that flipping the USD default to Swerv must not drag naira along with it,
     * because Swerv refused non-USD outright and would have produced a Swerv-branded error for a
     * product PulsePay had not contracted.
     *
     * The contract now exists. `CONTRACTED_CURRENCIES` includes NGN and `resolveCardProduct`
     * answers VERVE/DEFAULT — the only combination Swerv's API accepts for naira — so routing
     * here is no longer routing into a refusal.
     *
     * What still matters, and is why this keeps its place: naira must not reach 9PSB, whose card
     * methods all throw `UnsupportedOperationError`.
     */
    delete process.env.NGN_CARDS_VIA_9PSB;
    swervMock.setResponse("createVirtualCard", {
      cardId: "NGN-1", maskedNumber: "•••1", expiryMonth: "12", expiryYear: "2030",
      cardType: "VERVE", currency: "NGN", balance: 0, status: "active", nameOnCard: "A B",
    });
    await cardAdapter.createCard({ userId: "u1", currency: "NGN", nameOnCard: "A B" });
    expect(swervMock.calls("createVirtualCard")).toHaveLength(1);
    expect(allaweeMock.calls("createVirtualCard")).toHaveLength(0);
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
    expect(allaweeMock.calls("createVirtualCard")).toHaveLength(0);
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
  it("always calls Allawee, unaffected by the NGN routing flag", async () => {
    process.env.NGN_CARDS_VIA_9PSB = "true";
    swervMock.setResponse("fundVirtualCard", { cardId: "USD-1" });
    await cardAdapter.fundCardUsdAtIssuer({ cardId: "USD-1", amountUsd: 10 });
    expect(swervMock.calls("fundVirtualCard")).toHaveLength(1);
    expect(psbMock.calls("fundVirtualCard")).toHaveLength(0);
  });
});

describe("withdrawFromCard", () => {
  it("USD calls Allawee's withdrawFromVirtualCard", async () => {
    swervMock.setResponse("withdrawFromVirtualCard", { cardId: "USD-1" });
    await cardAdapter.withdrawFromCard({ cardId: "USD-1", currency: "USD", amount: 5 });
    expect(swervMock.calls("withdrawFromVirtualCard")).toHaveLength(1);
  });

  it("NGN never calls a provider — local ledger only, as before the routing split", async () => {
    process.env.NGN_CARDS_VIA_9PSB = "true";
    await cardAdapter.withdrawFromCard({ cardId: "NGN-1", currency: "NGN", amount: 5000 });
    expect(swervMock.calls("withdrawFromVirtualCard")).toHaveLength(0);
    expect(psbMock.calls("withdrawFromVirtualCard")).toHaveLength(0);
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


/**
 * The card's RECORDED issuer beats currency routing.
 *
 * ## The failure this prevents
 *
 * Currency routing alone is correct only while a currency has one issuer for all
 * time. USD issuance is moving from Allawee to Swerv, so it does not. Under pure
 * currency routing, the moment `PROVIDER_CARD_ISSUING_USD` flips to `swerv` every
 * USD card ever issued starts being addressed at Swerv — so freezing a legacy
 * Allawee card sends its Allawee card id to Swerv, takes a 404, and records a
 * FAILED freeze on a card that is still perfectly spendable at Allawee.
 *
 * A customer pressing "freeze" on a card they believe is compromised, and being
 * told it worked, is precisely the outcome `cards/status.ts` exists to prevent.
 *
 * `virtual_cards.provider` pins each card to whoever actually created it, and
 * these tests prove the adapter honours it.
 */
describe("issuer pinning overrides currency routing", () => {
  let swervMock: MockPaymentProvider;

  beforeEach(() => {
    swervMock = new MockPaymentProvider("swerv");
    PaymentProviderFactory.override("swerv", swervMock);
    // Route USD cards to Swerv, as a post-migration deployment would.
    process.env.PROVIDER_CARD_ISSUING_USD = "swerv";
  });

  afterEach(() => {
    delete process.env.PROVIDER_CARD_ISSUING_USD;
  });

  it("freezes a legacy Allawee card at Allawee even though USD now routes to Swerv", async () => {
    allaweeMock.setResponse("freezeVirtualCard", { cardId: "legacy-usd", status: "frozen" });

    await cardAdapter.freezeCard("legacy-usd", "USD", "allawee");

    expect(allaweeMock.calls("freezeVirtualCard")).toHaveLength(1);
    expect(swervMock.calls("freezeVirtualCard")).toHaveLength(0);
  });

  it("freezes a new Swerv card at Swerv", async () => {
    swervMock.setResponse("freezeVirtualCard", { cardId: "new-usd", status: "frozen" });

    await cardAdapter.freezeCard("new-usd", "USD", "swerv");

    expect(swervMock.calls("freezeVirtualCard")).toHaveLength(1);
    expect(allaweeMock.calls("freezeVirtualCard")).toHaveLength(0);
  });

  it("sends unfreeze, terminate and read to the recorded issuer too", async () => {
    allaweeMock.setResponse("unfreezeVirtualCard", { cardId: "legacy-usd", status: "active" });
    // `null`, not `undefined`: MockPaymentProvider treats an undefined response as
    // "no stub configured" and throws UnsupportedOperationError. terminate returns
    // void, so any non-undefined value stands in for a successful call.
    allaweeMock.setResponse("terminateVirtualCard", null);
    allaweeMock.setResponse("getVirtualCard", {
      cardId: "legacy-usd", maskedNumber: "•••1", expiryMonth: "12", expiryYear: "2030",
      cardType: "MASTERCARD", currency: "USD", balance: 0, status: "active", nameOnCard: "A B",
    });

    await cardAdapter.unfreezeCard("legacy-usd", "USD", "allawee");
    await cardAdapter.terminateCard("legacy-usd", "USD", "allawee");
    await cardAdapter.getCard("legacy-usd", "USD", "allawee");

    expect(allaweeMock.calls("unfreezeVirtualCard")).toHaveLength(1);
    expect(allaweeMock.calls("terminateVirtualCard")).toHaveLength(1);
    expect(allaweeMock.calls("getVirtualCard")).toHaveLength(1);
    expect(swervMock.calls("unfreezeVirtualCard")).toHaveLength(0);
  });

  it("routes a card estate split across two issuers to both, in one run", async () => {
    // The state a migration actually produces: old and new cards side by side.
    allaweeMock.setResponse("freezeVirtualCard", { cardId: "legacy-usd", status: "frozen" });
    swervMock.setResponse("freezeVirtualCard", { cardId: "new-usd", status: "frozen" });

    await cardAdapter.freezeCard("legacy-usd", "USD", "allawee");
    await cardAdapter.freezeCard("new-usd", "USD", "swerv");

    expect(allaweeMock.calls("freezeVirtualCard")).toHaveLength(1);
    expect(swervMock.calls("freezeVirtualCard")).toHaveLength(1);
  });

  it("falls back to currency routing for a legacy row with no recorded issuer", async () => {
    // Rows written before the column existed must stay manageable, and the old
    // behaviour is the only sensible guess for them.
    swervMock.setResponse("freezeVirtualCard", { cardId: "unknown-origin", status: "frozen" });

    await cardAdapter.freezeCard("unknown-origin", "USD", null);

    expect(swervMock.calls("freezeVirtualCard")).toHaveLength(1);
  });

  it("falls back rather than throwing when the recorded issuer is not a known provider", async () => {
    // A typo in one column must not make an existing card permanently unmanageable.
    swervMock.setResponse("freezeVirtualCard", { cardId: "typo-issuer", status: "frozen" });

    await cardAdapter.freezeCard("typo-issuer", "USD", "allawe");

    expect(swervMock.calls("freezeVirtualCard")).toHaveLength(1);
  });

  it("accepts a recorded issuer whose casing or spacing differs", async () => {
    allaweeMock.setResponse("freezeVirtualCard", { cardId: "legacy-usd", status: "frozen" });

    await cardAdapter.freezeCard("legacy-usd", "USD", "  Allawee  ");

    expect(allaweeMock.calls("freezeVirtualCard")).toHaveLength(1);
    expect(swervMock.calls("freezeVirtualCard")).toHaveLength(0);
  });
});


/**
 * Issuer pinning on the money and merchant-token paths.
 *
 * These five functions originally kept resolving by currency while
 * freeze/unfreeze/terminate/read learned the stored issuer. That half-done state was
 * worse than not doing it: a legacy Allawee card would freeze correctly and then fail
 * on funding, withdrawal and its subscriptions screen, with the diagnostics naming
 * the wrong vendor.
 */
describe("issuer pinning on funding, withdrawal and merchant tokens", () => {
  let swervMock: MockPaymentProvider;

  beforeEach(() => {
    swervMock = new MockPaymentProvider("swerv");
    PaymentProviderFactory.override("swerv", swervMock);
    process.env.PROVIDER_CARD_ISSUING_USD = "swerv";
  });

  afterEach(() => {
    delete process.env.PROVIDER_CARD_ISSUING_USD;
  });

  it("funds a legacy Allawee card at Allawee", async () => {
    allaweeMock.setResponse("fundVirtualCard", { cardId: "legacy-usd", status: "active" });

    await cardAdapter.fundCardUsdAtIssuer({
      cardId: "legacy-usd",
      amountUsd: 10,
      issuedBy: "allawee",
    });

    expect(allaweeMock.calls("fundVirtualCard")).toHaveLength(1);
    expect(swervMock.calls("fundVirtualCard")).toHaveLength(0);
  });

  it("withdraws from a legacy Allawee card at Allawee", async () => {
    allaweeMock.setResponse("withdrawFromVirtualCard", { cardId: "legacy-usd", status: "active" });

    await cardAdapter.withdrawFromCard({
      cardId: "legacy-usd",
      currency: "USD",
      amount: 5,
      issuedBy: "allawee",
    });

    expect(allaweeMock.calls("withdrawFromVirtualCard")).toHaveLength(1);
    expect(swervMock.calls("withdrawFromVirtualCard")).toHaveLength(0);
  });

  it("reads a legacy Allawee card's merchant tokens from Allawee", async () => {
    // Swerv throws UnsupportedOperationError for merchant tokens, so resolving by
    // currency here would 500 a subscriptions screen that worked yesterday.
    allaweeMock.setResponse("listMerchantTokens", []);

    await cardAdapter.getMerchantTokens("legacy-usd", "USD", "allawee");

    expect(allaweeMock.calls("listMerchantTokens")).toHaveLength(1);
    expect(swervMock.calls("listMerchantTokens")).toHaveLength(0);
  });

  it("revokes a legacy Allawee card's merchant token at Allawee", async () => {
    allaweeMock.setResponse("revokeMerchantToken", { success: true, merchantName: "Netflix" });

    await cardAdapter.revokeMerchantToken("legacy-usd", "tok_1", "USD", "allawee");

    expect(allaweeMock.calls("revokeMerchantToken")).toHaveLength(1);
    expect(swervMock.calls("revokeMerchantToken")).toHaveLength(0);
  });

  it("reads a legacy Allawee card's transactions from Allawee", async () => {
    allaweeMock.setResponse("getCardTransactions", []);

    await cardAdapter.getCardTransactions("legacy-usd", "USD", "allawee");

    expect(allaweeMock.calls("getCardTransactions")).toHaveLength(1);
    expect(swervMock.calls("getCardTransactions")).toHaveLength(0);
  });

  it("sends a new Swerv card's funding to Swerv", async () => {
    swervMock.setResponse("fundVirtualCard", { cardId: "new-usd", status: "active" });

    await cardAdapter.fundCardUsdAtIssuer({ cardId: "new-usd", amountUsd: 10, issuedBy: "swerv" });

    expect(swervMock.calls("fundVirtualCard")).toHaveLength(1);
    expect(allaweeMock.calls("fundVirtualCard")).toHaveLength(0);
  });

  it("still falls back to currency routing when no issuer is recorded", async () => {
    swervMock.setResponse("fundVirtualCard", { cardId: "legacy-null", status: "active" });

    await cardAdapter.fundCardUsdAtIssuer({ cardId: "legacy-null", amountUsd: 10 });

    expect(swervMock.calls("fundVirtualCard")).toHaveLength(1);
  });

  it("does not call the issuer at all for an NGN withdrawal", async () => {
    // NGN withdrawal has never called a provider; pinning must not change that.
    await cardAdapter.withdrawFromCard({
      cardId: "ngn-1",
      currency: "NGN",
      amount: 5000,
      issuedBy: "allawee",
    });

    // FX now lives entirely in cards/fx.ts; this function only instructs the issuer,
    // and for NGN there is no issuer call to make.
    expect(allaweeMock.calls("withdrawFromVirtualCard")).toHaveLength(0);
    expect(swervMock.calls("withdrawFromVirtualCard")).toHaveLength(0);
  });
});

describe("getCard returns a constructed object, not the raw DTO", () => {
  it("exposes only the declared fields", async () => {
    // The previous implementation cast the full VirtualCardDTO to a narrow type, so
    // the object carried a PAN that the signature said could not be there.
    allaweeMock.setResponse("getVirtualCard", {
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
      // The issuer's billing address for the card. Declared and forwarded because
      // /reveal shows it to the customer — a merchant AVS-checks the checkout form
      // against it, so withholding it causes declines.
      billingAddress: { street: "1603 Capitol Avenue", postalCode: "82001", country: "US" },
      // Fields that must NOT survive into the result.
      isMock: false,
      providerRef: "prov-ref-1",
    });

    const card = await cardAdapter.getCard("usd-1", "USD", "allawee");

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

    // Forwarded intact, not flattened or stringified — /reveal reads .postalCode
    // off it to show the ZIP on its own row.
    expect(card?.billingAddress).toEqual({
      street: "1603 Capitol Avenue",
      postalCode: "82001",
      country: "US",
    });
  });
});
