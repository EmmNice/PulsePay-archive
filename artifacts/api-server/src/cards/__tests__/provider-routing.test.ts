import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { cardProviderNameFor } from "../provider-routing.js";

/**
 * `cardProviderNameFor` is the one place the currency -> issuer decision is
 * made. These tests exist to lock in the two halves of the 2026-08-19 product
 * decision (9PSB for NGN, Allawee for USD) and, just as importantly, to prove
 * the DEFAULT behaviour (flag unset) has not changed: NGN must keep routing to
 * Allawee until `NGN_CARDS_VIA_9PSB=true` is explicitly set, because
 * `PsbAdapter` does not implement any card method yet — flipping the default
 * would turn every NGN card action into a guaranteed UnsupportedOperationError.
 */
describe("cardProviderNameFor", () => {
  const ORIGINAL = process.env.NGN_CARDS_VIA_9PSB;

  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.NGN_CARDS_VIA_9PSB;
    else process.env.NGN_CARDS_VIA_9PSB = ORIGINAL;
  });

  describe("USD", () => {
    it("always routes to Allawee, flag unset", () => {
      delete process.env.NGN_CARDS_VIA_9PSB;
      expect(cardProviderNameFor("USD")).toBe("allawee");
    });

    it("always routes to Allawee, flag explicitly true — USD is not affected by the NGN switch", () => {
      process.env.NGN_CARDS_VIA_9PSB = "true";
      expect(cardProviderNameFor("USD")).toBe("allawee");
    });

    it("always routes to Allawee, flag explicitly false", () => {
      process.env.NGN_CARDS_VIA_9PSB = "false";
      expect(cardProviderNameFor("USD")).toBe("allawee");
    });
  });

  describe("NGN", () => {
    it("defaults to Allawee when the flag is unset — 9PSB has no card API yet", () => {
      delete process.env.NGN_CARDS_VIA_9PSB;
      expect(cardProviderNameFor("NGN")).toBe("allawee");
    });

    it("defaults to Allawee for any value other than the exact string \"true\"", () => {
      for (const v of ["1", "TRUE", "yes", "on", ""]) {
        process.env.NGN_CARDS_VIA_9PSB = v;
        expect(cardProviderNameFor("NGN"), `value ${JSON.stringify(v)}`).toBe("allawee");
      }
    });

    it("routes to 9PSB once NGN_CARDS_VIA_9PSB=true is set", () => {
      process.env.NGN_CARDS_VIA_9PSB = "true";
      expect(cardProviderNameFor("NGN")).toBe("psb");
    });
  });
});
