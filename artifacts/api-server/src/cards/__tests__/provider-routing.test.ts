import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { cardProviderNameFor } from "../provider-routing.js";

/**
 * `cardProviderNameFor` is the one place the currency -> issuer decision is made.
 *
 * These originally locked in the 2026-08-19 product decision (9PSB for NGN, the issuer for USD).
 * **USD now routes to Swerv**, which is a deliberate change of default, not a regression:
 * the issuer is in `RETIRED_PROVIDERS`, so defaulting USD there resolved to a provider
 * `providerConfigured` refuses, and card issuing was unavailable unless a deployment knew to
 * set `PROVIDER_CARD_ISSUING_USD=swerv` by hand.
 *
 * **NGN now routes to Swerv too**, as of 2026-09-07. It used to assert the retired the issuer, which
 * was the honest fail-closed answer while no naira issuer was contracted: `providerConfigured`
 * refuses a retired provider, so the capability reported itself unavailable instead of routing
 * naira into an adapter that would refuse it at vend time.
 *
 * Swerv's Verve product is now the contracted naira card, so that placeholder became the wrong
 * answer. Note the routing change alone was not enough — `CONTRACTED_CURRENCIES` in
 * `SwervAdapter` had to gain NGN in the same change, or naira would have resolved to a provider
 * that refuses it, which is a worse failure than the placeholder was.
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
    it("defaults to Swerv when the flag is unset — Verve is the contracted naira card", () => {
      delete process.env.NGN_CARDS_VIA_9PSB;
      expect(cardProviderNameFor("NGN")).toBe("swerv");
    });

    it("defaults to Swerv for any value other than the exact string \"true\"", () => {
      /*
       * The exact-string rule is the point of this case, not the provider name: a truthy-looking
       * value must not silently reroute naira card issuing to 9PSB, whose card methods all throw.
       */
      for (const v of ["1", "TRUE", "yes", "on", ""]) {
        process.env.NGN_CARDS_VIA_9PSB = v;
        expect(cardProviderNameFor("NGN"), `value ${JSON.stringify(v)}`).toBe("swerv");
      }
    });

    it("routes to 9PSB once NGN_CARDS_VIA_9PSB=true is set", () => {
      process.env.NGN_CARDS_VIA_9PSB = "true";
      expect(cardProviderNameFor("NGN")).toBe("psb");
    });
  });
});
