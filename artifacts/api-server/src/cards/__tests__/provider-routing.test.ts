import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { cardProviderNameFor } from "../provider-routing.js";

/**
 * `cardProviderNameFor` is the one place the currency -> issuer decision is made.
 *
 * These originally locked in the 2026-08-19 product decision (9PSB for NGN, Allawee for USD).
 * **USD now routes to Swerv**, which is a deliberate change of default, not a regression:
 * Allawee is in `RETIRED_PROVIDERS`, so defaulting USD there resolved to a provider
 * `providerConfigured` refuses, and card issuing was unavailable unless a deployment knew to
 * set `PROVIDER_CARD_ISSUING_USD=swerv` by hand.
 *
 * The NGN half is unchanged and still asserts the retired provider. That is the fail-closed
 * default described on `DEFAULTS`: there is no contracted NGN issuer, `PsbAdapter` implements
 * no card method, and the list cannot be empty — so NGN resolves to something that reports
 * unconfigured rather than to something that would throw at vend time.
 */
describe("cardProviderNameFor", () => {
  const ORIGINAL = process.env.NGN_CARDS_VIA_9PSB;

  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.NGN_CARDS_VIA_9PSB;
    else process.env.NGN_CARDS_VIA_9PSB = ORIGINAL;
  });

  describe("USD", () => {
    it("routes to Swerv, flag unset", () => {
      delete process.env.NGN_CARDS_VIA_9PSB;
      expect(cardProviderNameFor("USD")).toBe("swerv");
    });

    it("routes to Swerv, flag explicitly true — USD is not affected by the NGN switch", () => {
      process.env.NGN_CARDS_VIA_9PSB = "true";
      expect(cardProviderNameFor("USD")).toBe("swerv");
    });

    it("routes to Swerv, flag explicitly false", () => {
      process.env.NGN_CARDS_VIA_9PSB = "false";
      expect(cardProviderNameFor("USD")).toBe("swerv");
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
