import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { cardProviderNameFor } from "../provider-routing.js";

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
      for (const v of ["1", "TRUE", "yes", "on", ""]) {
        process.env.NGN_CARDS_VIA_9PSB = v;
        expect(cardProviderNameFor("NGN"), `value ${JSON.stringify(v)}`).toBe("swerv");
      }
    });

    it("ignores retired NGN_CARDS_VIA_9PSB=true and stays on Swerv", () => {
      process.env.NGN_CARDS_VIA_9PSB = "true";
      expect(cardProviderNameFor("NGN")).toBe("swerv");
    });
  });
});
