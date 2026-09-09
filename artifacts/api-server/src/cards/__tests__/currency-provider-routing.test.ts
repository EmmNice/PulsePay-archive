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
 * Two registered issuers, which is what makes "route to the right one" a real assertion.
 *
 * Swerv issues both currencies today; 9PSB is reachable through `NGN_CARDS_VIA_9PSB` and is
 * used below as the second destination. A single-provider version of this file could not tell
 * correct routing from no routing at all.
 *
 * A third mock for a retired issuer used to live here, so the pinning suite could prove a card
 * held at the old vendor stayed addressable after the USD default moved. That vendor's adapter
 * was deleted on 2026-09-07 — production held no card at it — and the suite now pins the
 * property that replaced it: an issuer the factory cannot resolve is REFUSED, never silently
 * re-addressed. See "issuer pinning overrides currency routing" below.
 */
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
    /*
     * This asserted the opposite until 2026-09-07: NGN went to the now-retired issuer, and the point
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
    /*
     * INVERTED, deliberately. This asserted that a naira withdrawal called no provider — "local
     * ledger only" — which is the defect, not the design: `withdrawFromCard` returned
     * `{ settlement: "CONFIRMED" }` for any non-USD card without contacting anyone, so a card
     * whose issuer held ₦1 could pay ₦2,002 into a wallet.
     *
     * PROVIDER VERIFIED 2026-09-09: `POST /cards/{id}/withdraw` works on an NGN/Verve card and
     * moves the issuer's balance, so there was never a provider reason for the shortcut.
     */
    process.env.NGN_CARDS_VIA_9PSB = "true";
    psbMock.setResponse("withdrawFromVirtualCard", { providerTransactionId: "t1", providerReference: "r1" });
    await cardAdapter.withdrawFromCard({ cardId: "NGN-1", currency: "NGN", amount: 5000 });
    // Routed by currency: the NGN issuer, not the USD one.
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


/**
 * The card's RECORDED issuer beats currency routing — and an issuer we cannot reach is
 * REFUSED rather than swapped for one we can.
 *
 * ## The failure this prevents
 *
 * Currency routing alone is correct only while a currency has one issuer for all time, and it
 * does not. The moment `PROVIDER_CARD_ISSUING_USD` changes, every USD card ever issued starts
 * being addressed at the new provider — so freezing a card held at the old one sends the old
 * issuer's card id to the new one, takes a 404, and records a FAILED freeze on a card that is
 * still perfectly spendable.
 *
 * A customer pressing "freeze" on a card they believe is compromised, and being told it
 * worked, is precisely the outcome `cards/status.ts` exists to prevent.
 *
 * `virtual_cards.provider` pins each card to whoever actually created it, and these tests
 * prove the adapter honours it.
 *
 * ## The refusal, which used to be a fallback
 *
 * An unresolvable stored issuer used to `console.warn` and fall through to currency routing, on
 * the reasoning that "a typo in one column must not make an existing card unmanageable". That
 * traded a visible problem for an invisible one: the card was not unmanageable, it was
 * addressed at the WRONG issuer, with the id of a card held somewhere else. Best case a 404
 * that marks a healthy card FAILED; worst case that id means something at the other issuer.
 *
 * It now throws, and the test that used to assert the fallback asserts the refusal.
 */
describe("issuer pinning overrides currency routing", () => {
  beforeEach(() => {
    // Route USD cards to Swerv, as a post-migration deployment would.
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
    // `null`, not `undefined`: MockPaymentProvider treats an undefined response as
    // "no stub configured" and throws UnsupportedOperationError. terminate returns
    // void, so any non-undefined value stands in for a successful call.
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
    // The state a migration actually produces: old and new cards side by side.
    psbMock.setResponse("freezeVirtualCard", { cardId: "other-issuer-usd", status: "frozen" });
    swervMock.setResponse("freezeVirtualCard", { cardId: "new-usd", status: "frozen" });

    await cardAdapter.freezeCard("other-issuer-usd", "USD", "psb");
    await cardAdapter.freezeCard("new-usd", "USD", "swerv");

    expect(psbMock.calls("freezeVirtualCard")).toHaveLength(1);
    expect(swervMock.calls("freezeVirtualCard")).toHaveLength(1);
  });

  it("falls back to currency routing for a legacy row with no recorded issuer", async () => {
    // Rows written before the column existed must stay manageable, and the old
    // behaviour is the only sensible guess for them.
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

/**
 * A stored issuer the factory cannot resolve must stop the operation, not redirect it.
 *
 * This is the regression guard for the deletion of a card issuer. Nothing can write an
 * unregistered name today — the column is populated from `ProviderName` — so this is the net
 * under a removed adapter, a hand-edited row, or a rollback to a build that does not know the
 * name. Each case ends with a card id belonging to one issuer and a request about to be sent
 * to another.
 */
describe("an unresolvable recorded issuer", () => {
  beforeEach(() => {
    process.env.PROVIDER_CARD_ISSUING_USD = "swerv";
  });
  afterEach(() => {
    delete process.env.PROVIDER_CARD_ISSUING_USD;
  });

  /**
   * Every per-card operation that PROPAGATES the refusal, so none can regain the fallback
   * on its own.
   *
   * `getCard` is deliberately absent and has its own case below: it catches everything and
   * answers null by contract, because it backs the CVV reveal and degrading is correct
   * there. What it must still not do is call a different issuer.
   */
  const OPERATIONS: Array<[string, (issuer: string) => Promise<unknown>]> = [
    ["freezeCard", (i) => cardAdapter.freezeCard("held-elsewhere", "USD", i)],
    ["unfreezeCard", (i) => cardAdapter.unfreezeCard("held-elsewhere", "USD", i)],
    ["terminateCard", (i) => cardAdapter.terminateCard("held-elsewhere", "USD", i)],
    ["getCardTransactions", (i) => cardAdapter.getCardTransactions("held-elsewhere", "USD", i)],
  ];

  for (const [name, run] of OPERATIONS) {
    it(`${name} refuses rather than re-addressing the card`, async () => {
      // Stubbed so that a fallback to Swerv would SUCCEED. If the refusal is ever
      // softened back into a warning, this stub is what the card gets sent to — which
      // is exactly the silent misroute being guarded against, and the test would then
      // fail on the rejection assertion rather than passing quietly.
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

      // The point of the whole suite: nothing reached the wrong issuer.
      expect(swervMock.calls("freezeVirtualCard")).toHaveLength(0);
      expect(swervMock.calls("unfreezeVirtualCard")).toHaveLength(0);
      expect(swervMock.calls("terminateVirtualCard")).toHaveLength(0);
      expect(swervMock.calls("getVirtualCard")).toHaveLength(0);
      expect(swervMock.calls("getCardTransactions")).toHaveLength(0);
    });
  }

  it("getCard degrades to null without reading a different issuer's card", async () => {
    /*
     * `getCard` catches and returns null by contract — "callers must degrade rather than
     * fabricate" — and that is right for the path it serves: /reveal fetching a CVV, where a
     * blank is acceptable and a wrong card's CVV is not.
     *
     * So the assertion here is not about the error. It is that the fallback did not happen:
     * a stub is armed on Swerv that would return a full card object, and the test proves it
     * was never asked. If the refusal were softened, this would silently return ANOTHER
     * CARD'S details to a reveal request.
     */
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
    // The two facts an operator needs: which issuer the row names, and that nothing
    // was sent anywhere else.
    expect(err!.message).toContain("a-provider-we-removed");
    expect(err!.message).toMatch(/has NOT been re-addressed/);
  });

  it("still refuses a name that merely LOOKS like a registered one", async () => {
    // A typo used to fall through to currency routing. "swer" is not "swerv", and a
    // card whose column says "swer" is a card whose provenance we do not know.
    swervMock.setResponse("freezeVirtualCard", { cardId: "typo-issuer", status: "frozen" });

    await expect(cardAdapter.freezeCard("typo-issuer", "USD", "swer")).rejects.toThrow(
      /no longer a provider PulsePay can reach/i,
    );
    expect(swervMock.calls("freezeVirtualCard")).toHaveLength(0);
  });
});


/**
 * Issuer pinning on the money and merchant-token paths.
 *
 * These five functions originally kept resolving by currency while
 * freeze/unfreeze/terminate/read learned the stored issuer. That half-done state was
 * worse than not doing it: a card held at a previous issuer would freeze correctly and
 * then fail on funding, withdrawal and its subscriptions screen, with the diagnostics
 * naming the wrong vendor.
 */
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
    // Swerv throws UnsupportedOperationError for merchant tokens, so resolving by
    // currency here would 500 a subscriptions screen that worked yesterday.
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
    // Funding is the one where a misroute could move money at the wrong provider, so it
    // gets its own case rather than relying on the freeze path's guard.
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
    /*
     * INVERTED for the same reason as its sibling above: a naira withdrawal now reaches the
     * issuer. What this test still protects is the PINNING — the call must go to the provider
     * recorded on the card (`issuedBy`), not to whatever currency routing resolves to today, or
     * flipping a routing variable would send one issuer's card id to another.
     */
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
    // The previous implementation cast the full VirtualCardDTO to a narrow type, so
    // the object carried a PAN that the signature said could not be there.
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
      // The issuer's billing address for the card. Declared and forwarded because
      // /reveal shows it to the customer — a merchant AVS-checks the checkout form
      // against it, so withholding it causes declines.
      billingAddress: { street: "1603 Capitol Avenue", postalCode: "82001", country: "US" },
      // Fields that must NOT survive into the result.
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

    // Forwarded intact, not flattened or stringified — /reveal reads .postalCode
    // off it to show the ZIP on its own row.
    expect(card?.billingAddress).toEqual({
      street: "1603 Capitol Avenue",
      postalCode: "82001",
      country: "US",
    });
  });
});
