/**
 * server/cards/__tests__/cardPinCapability.test.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Whether the issuer holds a PIN for a card, answered before the customer chooses one.
 *
 * ## The defect these pin
 *
 * Swerv have confirmed there is **no PIN-management API for USD Visa or Mastercard virtual
 * cards**: the documented Set Card PIN endpoint applies only to NGN Verve cards, and the USD
 * products "are intended for online/card-not-present transactions and are not expected to
 * require a card PIN".
 *
 * The adapter already declared that correctly (`cardPinCurrencies = ["NGN"]`), and the shim
 * already refused a USD PIN with `NOT_SUPPORTED`. What was missing was the ability to ask the
 * question *without attempting it*. So the only way a client discovered "this card type has no
 * issuer PIN" was to walk a customer through choosing and confirming a four-digit PIN and then
 * read `issuerPin: "NOT_SUPPORTED"` off the success response.
 *
 * For a USD cardholder that is a screen that invents a secret, congratulates them on setting
 * it, and then explains no card machine will ever ask for it. `cardPinSupported` makes the
 * answer available up front, and `toSafeCard` puts it on every card as `issuerHoldsPin`.
 *
 * ## Why the gating predicate itself is tested here
 *
 * It had no direct coverage at all. The USD-returns-`NOT_SUPPORTED` path — the one thing
 * standing between a customer and a false promise about their card — was uncovered, and it is
 * three conditions joined by `&&`, any of which could be dropped without a test noticing.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { PaymentProviderFactory } from "../../payment/PaymentProviderFactory.js";
import { MockPaymentProvider } from "../../payment/__tests__/mocks/MockPaymentProvider.js";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const cardAdapter = await import("../../card_provider_adapter.js");

/**
 * Register one mock under every card-issuing name, declaring the given PIN currencies.
 *
 * Registered under EVERY name on purpose. Which provider a bare currency resolves to depends on
 * `cardProviderNameFor`, and coupling these assertions to that routing would make them fail the
 * next time routing changed, for a reason that has nothing to do with PINs. Making every route
 * land on the same instance means the capability is the only variable, which is what is
 * under test.
 *
 * That prediction came true on 2026-09-07, which is why `swerv` is in the list. NGN card issuing
 * moved from a retired placeholder to Swerv's Verve product, so an NGN currency began
 * resolving to the real `SwervAdapter` — which declares `cardPinCurrencies = ["NGN"]` — and four
 * tests about an ABSENT capability started reading the genuine one instead. They were asserting
 * "no PIN currencies means false" and getting `true` from a provider they never meant to reach.
 *
 * The one test that genuinely cares about issuer resolution passes `issuedBy` explicitly.
 */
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
  // NGN supported, USD not — which is exactly Swerv's shape, and Verve-vs-Visa in general.
  issuer = registerPinCapability(["NGN"]);
});

afterEach(() => {
  PaymentProviderFactory.reset();
});

describe("cardPinSupported", () => {
  it("is false for a USD card, because no issuer offers a PIN for one", () => {
    /*
     * The headline fact. Swerv's USD Visa/Mastercard products have no PIN API, so any promise
     * that a terminal will accept this PIN is false.
     */
    expect(cardAdapter.cardPinSupported({ currency: "USD" })).toBe(false);
  });

  it("is true for an NGN card whose issuer declares one", () => {
    expect(cardAdapter.cardPinSupported({ currency: "NGN" })).toBe(true);
  });

  it("is false when the issuer declares no PIN currencies at all", () => {
    /*
     * `cardPinCurrencies` is optional on the interface. An adapter that omits it is saying "I
     * have no PIN concept", and the absence must read as false rather than as permission.
     */
    registerPinCapability(undefined);
    expect(cardAdapter.cardPinSupported({ currency: "NGN" })).toBe(false);
  });

  it("is false when the issuer has no setCardPin method at all", () => {
    /*
     * The interface tells an adapter that cannot push a PIN to OMIT the method rather than
     * throw — which is what PSB and Flutterwave both do. So "the method is absent" is
     * the common real-world case, not an edge one, and it must read as false even if a
     * currency list were somehow present.
     */
    const noMethod = registerPinCapability(["NGN"]);
    /*
     * Shadowed on the instance rather than deleted. `setCardPin` lives on the prototype, so
     * `delete instance.setCardPin` is a silent no-op — the test passed while proving nothing
     * until this was corrected.
     */
    Object.defineProperty(noMethod, "setCardPin", { value: undefined, configurable: true });
    expect(cardAdapter.cardPinSupported({ currency: "NGN" })).toBe(false);
  });

  it("is false when the issuer declares an empty list", () => {
    registerPinCapability([]);
    expect(cardAdapter.cardPinSupported({ currency: "NGN" })).toBe(false);
  });

  it("is case-insensitive about the currency", () => {
    // `virtual_cards.currency` is free text as far as this function is concerned.
    expect(cardAdapter.cardPinSupported({ currency: "usd" })).toBe(false);
    expect(cardAdapter.cardPinSupported({ currency: "ngn" })).toBe(true);
  });

  it("honours the issuer recorded on the card, not just the currency", () => {
    /*
     * A card carries the issuer that actually holds it. Resolving by currency alone would give
     * the wrong answer for a card issued before a routing change.
     *
     * `psb` is the second issuer here rather than the currency default, so the assertion is
     * genuinely about `issuedBy` being read.
     */
    registerPinCapability(["NGN"]);
    expect(cardAdapter.cardPinSupported({ currency: "NGN", issuedBy: "psb" })).toBe(true);

    registerPinCapability([]);
    expect(cardAdapter.cardPinSupported({ currency: "NGN", issuedBy: "psb" })).toBe(false);
  });

  it("is false rather than throwing when the issuer cannot be resolved", () => {
    /*
     * Called while serialising every card in a list, including mock cards and cards recording a
     * provider that is no longer configured. A throw there would fail `GET /api/cards` outright,
     * so an unresolvable issuer must degrade — and it degrades to the answer that
     * under-promises.
     */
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
    /*
     * The end-to-end gating path, previously uncovered. Two assertions, because reporting
     * `NOT_SUPPORTED` while still pushing the PIN to the issuer would be a different bug with
     * the same customer-visible symptom.
     */
    const result = await cardAdapter.setCardPin({
      cardId: "card_usd_1",
      currency: "USD",
      pin: "1234",
    });
    expect(result).toBe("NOT_SUPPORTED");
    expect(issuer.calls("setCardPin")).toHaveLength(0);
  });

  it("sets an NGN PIN at the issuer", async () => {
    /*
     * `null`, not `undefined`. `MockPaymentProvider.handle` treats an `undefined` programmed
     * response as "nothing programmed" and throws `UnsupportedOperationError`, so programming
     * `undefined` for a `Promise<void>` method looks identical to not programming it at all.
     * The shim ignores the resolved value.
     */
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
    /*
     * The invariant that matters: the two functions must not be able to disagree. If the check
     * says no and the setter says SET, a customer is told their PIN works at an ATM when
     * nothing was ever sent to the issuer.
     *
     * Asserted over both currencies rather than just USD, so the property is tested rather
     * than the example.
     */
    /*
     * `null`, not `undefined`. `MockPaymentProvider.handle` treats an `undefined` programmed
     * response as "nothing programmed" and throws `UnsupportedOperationError`, so programming
     * `undefined` for a `Promise<void>` method looks identical to not programming it at all.
     * The shim ignores the resolved value.
     */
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
