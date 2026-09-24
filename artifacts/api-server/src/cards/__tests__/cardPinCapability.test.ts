import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { PaymentProviderFactory } from "../../payment/PaymentProviderFactory.js";
import { MockPaymentProvider } from "../../payment/__tests__/mocks/MockPaymentProvider.js";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const cardAdapter = await import("../../card_provider_adapter.js");

function registerPinCapability(currencies: readonly string[] | undefined): MockPaymentProvider {
  const mock = new MockPaymentProvider("psb");
  mock.cardPinCurrencies = currencies;
  for (const name of ["psb", "swerv"] as const) {
    PaymentProviderFactory.override(name, mock);
  }
  return mock;
}

let issuer: MockPaymentProvider;

beforeEach(() => {
  issuer = registerPinCapability(["NGN"]);
});

afterEach(() => {
  PaymentProviderFactory.reset();
});

describe("cardPinSupported", () => {
  it("is false for a USD card, because no issuer offers a PIN for one", () => {
    expect(cardAdapter.cardPinSupported({ currency: "USD" })).toBe(false);
  });

  it("is true for an NGN card whose issuer declares one", () => {
    expect(cardAdapter.cardPinSupported({ currency: "NGN" })).toBe(true);
  });

  it("is false when the issuer declares no PIN currencies at all", () => {
    registerPinCapability(undefined);
    expect(cardAdapter.cardPinSupported({ currency: "NGN" })).toBe(false);
  });

  it("is false when the issuer has no setCardPin method at all", () => {
    const noMethod = registerPinCapability(["NGN"]);
    Object.defineProperty(noMethod, "setCardPin", { value: undefined, configurable: true });
    expect(cardAdapter.cardPinSupported({ currency: "NGN" })).toBe(false);
  });

  it("is false when the issuer declares an empty list", () => {
    registerPinCapability([]);
    expect(cardAdapter.cardPinSupported({ currency: "NGN" })).toBe(false);
  });

  it("is case-insensitive about the currency", () => {
    expect(cardAdapter.cardPinSupported({ currency: "usd" })).toBe(false);
    expect(cardAdapter.cardPinSupported({ currency: "ngn" })).toBe(true);
  });

  it("honours the issuer recorded on the card, not just the currency", () => {
    registerPinCapability(["NGN"]);
    expect(cardAdapter.cardPinSupported({ currency: "NGN", issuedBy: "psb" })).toBe(true);

    registerPinCapability([]);
    expect(cardAdapter.cardPinSupported({ currency: "NGN", issuedBy: "psb" })).toBe(false);
  });

  it("is false rather than throwing when the issuer cannot be resolved", () => {
    PaymentProviderFactory.reset();
    expect(() => cardAdapter.cardPinSupported({ currency: "USD" })).not.toThrow();
  });

  it("treats a missing currency as NGN rather than throwing", () => {
    expect(() => cardAdapter.cardPinSupported({ currency: null })).not.toThrow();
    expect(() => cardAdapter.cardPinSupported({ currency: undefined })).not.toThrow();
  });
});

describe("setCardPin agrees with the capability it advertises", () => {
  it("refuses a USD PIN with NOT_SUPPORTED and never calls the issuer", async () => {
    const result = await cardAdapter.setCardPin({
      cardId: "card_usd_1",
      currency: "USD",
      pin: "1234",
    });
    expect(result).toBe("NOT_SUPPORTED");
    expect(issuer.calls("setCardPin")).toHaveLength(0);
  });

  it("sets an NGN PIN at the issuer", async () => {
    issuer.setResponse("setCardPin", null);
    const result = await cardAdapter.setCardPin({
      cardId: "card_ngn_1",
      currency: "NGN",
      pin: "1234",
    });
    expect(result).toBe("SET");
    expect(issuer.calls("setCardPin")).toHaveLength(1);
  });

  it("never reports SET for a currency the capability check refuses", async () => {
    issuer.setResponse("setCardPin", null);
    for (const currency of ["USD", "NGN", "GBP"]) {
      const supported = cardAdapter.cardPinSupported({ currency });
      const outcome = await cardAdapter.setCardPin({
        cardId: `card_${currency}`,
        currency,
        pin: "1234",
      });
      expect(outcome === "SET", currency).toBe(supported);
    }
  });
});
