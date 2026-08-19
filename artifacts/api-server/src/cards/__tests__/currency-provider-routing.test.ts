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

let allaweeMock: MockPaymentProvider;
let psbMock: MockPaymentProvider;
const ORIGINAL_FLAG = process.env.NGN_CARDS_VIA_9PSB;

beforeEach(() => {
  allaweeMock = new MockPaymentProvider("allawee");
  psbMock = new MockPaymentProvider("psb");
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
    allaweeMock.setResponse("createVirtualCard", {
      cardId: "USD-1", maskedNumber: "•••1", expiryMonth: "12", expiryYear: "2030",
      cardType: "MASTERCARD", currency: "USD", balance: 0, status: "active", nameOnCard: "A B",
    });
    await cardAdapter.createCard({ userId: "u1", currency: "USD", nameOnCard: "A B" });
    expect(allaweeMock.calls("createVirtualCard")).toHaveLength(1);
    expect(psbMock.calls("createVirtualCard")).toHaveLength(0);
  });

  it("NGN creates at Allawee when the flag is unset (today's default)", async () => {
    delete process.env.NGN_CARDS_VIA_9PSB;
    allaweeMock.setResponse("createVirtualCard", {
      cardId: "NGN-1", maskedNumber: "•••1", expiryMonth: "12", expiryYear: "2030",
      cardType: "VERVE", currency: "NGN", balance: 0, status: "active", nameOnCard: "A B",
    });
    await cardAdapter.createCard({ userId: "u1", currency: "NGN", nameOnCard: "A B" });
    expect(allaweeMock.calls("createVirtualCard")).toHaveLength(1);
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
    expect(allaweeMock.calls("createVirtualCard")).toHaveLength(0);
  });
});

describe("freezeCard / unfreezeCard / terminateCard / getCard", () => {
  it("route by the CARD'S currency argument, not a global default", async () => {
    process.env.NGN_CARDS_VIA_9PSB = "true";

    allaweeMock.setResponse("freezeVirtualCard", { cardId: "USD-1", status: "frozen" });
    psbMock.setResponse("freezeVirtualCard", { cardId: "NGN-1", status: "frozen" });

    await cardAdapter.freezeCard("USD-1", "USD");
    await cardAdapter.freezeCard("NGN-1", "NGN");

    expect(allaweeMock.calls("freezeVirtualCard")).toHaveLength(1);
    expect(allaweeMock.calls("freezeVirtualCard")[0].args[0]).toBe("USD-1");
    expect(psbMock.calls("freezeVirtualCard")).toHaveLength(1);
    expect(psbMock.calls("freezeVirtualCard")[0].args[0]).toBe("NGN-1");
  });

  it("getCard resolves per-currency and never crosses providers", async () => {
    process.env.NGN_CARDS_VIA_9PSB = "true";
    allaweeMock.setResponse("getVirtualCard", { cardId: "USD-1", cvv: "111", status: "active" });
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
    allaweeMock.setResponse("fundVirtualCard", { cardId: "USD-1" });
    await cardAdapter.fundCardUsdAtIssuer({ cardId: "USD-1", amountUsd: 10 });
    expect(allaweeMock.calls("fundVirtualCard")).toHaveLength(1);
    expect(psbMock.calls("fundVirtualCard")).toHaveLength(0);
  });
});

describe("withdrawFromCard", () => {
  it("USD calls Allawee's withdrawFromVirtualCard", async () => {
    allaweeMock.setResponse("withdrawFromVirtualCard", { cardId: "USD-1" });
    await cardAdapter.withdrawFromCard({ cardId: "USD-1", currency: "USD", amount: 5, fxBaseRate: 1650 });
    expect(allaweeMock.calls("withdrawFromVirtualCard")).toHaveLength(1);
  });

  it("NGN never calls a provider — local ledger only, as before the routing split", async () => {
    process.env.NGN_CARDS_VIA_9PSB = "true";
    await cardAdapter.withdrawFromCard({ cardId: "NGN-1", currency: "NGN", amount: 5000, fxBaseRate: 1650 });
    expect(allaweeMock.calls("withdrawFromVirtualCard")).toHaveLength(0);
    expect(psbMock.calls("withdrawFromVirtualCard")).toHaveLength(0);
  });
});

describe("getMerchantTokens / revokeMerchantToken", () => {
  it("route by currency", async () => {
    process.env.NGN_CARDS_VIA_9PSB = "true";
    allaweeMock.setResponse("listMerchantTokens", []);
    psbMock.setResponse("listMerchantTokens", []);
    await cardAdapter.getMerchantTokens("USD-1", "USD");
    await cardAdapter.getMerchantTokens("NGN-1", "NGN");
    expect(allaweeMock.calls("listMerchantTokens")).toHaveLength(1);
    expect(psbMock.calls("listMerchantTokens")).toHaveLength(1);

    allaweeMock.setResponse("revokeMerchantToken", { success: true, merchantName: "X" });
    psbMock.setResponse("revokeMerchantToken", { success: true, merchantName: "Y" });
    await cardAdapter.revokeMerchantToken("USD-1", "tok1", "USD");
    await cardAdapter.revokeMerchantToken("NGN-1", "tok2", "NGN");
    expect(allaweeMock.calls("revokeMerchantToken")).toHaveLength(1);
    expect(psbMock.calls("revokeMerchantToken")).toHaveLength(1);
  });
});
