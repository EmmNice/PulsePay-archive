import { describe, it, expect } from "vitest";

import {
  BANNER_CTA_TYPES,
  BANNER_DESTINATIONS,
  findBannerDestination,
  isBannerDestinationId,
  validateBannerCta,
} from "../bannerDestinations";

describe("the catalogue is well formed", () => {
  it("has unique ids", () => {
    const ids = BANNER_DESTINATIONS.map((d) => d.id);
    expect(new Set(ids).size, "duplicate destination id").toBe(ids.length);
  });

  it("gives every destination a human label and a group", () => {
    for (const d of BANNER_DESTINATIONS) {
      expect(d.label.trim().length, `${d.id} needs a label an operator can read`).toBeGreaterThan(0);
      expect(d.group.trim().length, `${d.id} needs a group`).toBeGreaterThan(0);
      expect(d.id, `${d.id} must not look like a route`).not.toMatch(/[/\s]/);
    }
  });

  it("covers the destinations the owner asked for", () => {
    const ids = BANNER_DESTINATIONS.map((d) => d.id);
    for (const required of [
      "home", "transfer", "vault", "subscriptions", "airtime", "data",
      "bills_electricity", "bills_cable", "cards", "fin", "transactions",
      "referrals", "profile", "settings", "kyc", "notifications", "support",
    ]) {
      expect(ids, `missing destination: ${required}`).toContain(required);
    }
  });

  it("flags the destinations that will ask something of the customer", () => {
    expect(findBannerDestination("cards")?.entersCardSection).toBe(true);
    expect(findBannerDestination("card_create")?.requiresKyc).toBe(true);
  });

  it("excludes destinations that cannot work from a banner", () => {
    const ids = BANNER_DESTINATIONS.map((d) => d.id);
    for (const excluded of ["card_detail", "transaction_detail", "vault_detail", "login", "signup", "otp"]) {
      expect(ids, `${excluded} cannot be a banner destination`).not.toContain(excluded);
    }
  });
});

describe("id validation", () => {
  it("accepts a known id", () => {
    expect(isBannerDestinationId("airtime")).toBe(true);
  });

  it("rejects an unknown id, a route, and a non-string", () => {
    expect(isBannerDestinationId("not_a_destination")).toBe(false);
    expect(isBannerDestinationId("/airtime")).toBe(false);
    expect(isBannerDestinationId(42)).toBe(false);
    expect(isBannerDestinationId(null)).toBe(false);
  });
});

describe("validateBannerCta", () => {
  it("allows a non-clickable announcement", () => {
    expect(validateBannerCta({ ctaType: "none" })).toBeNull();
    expect(validateBannerCta({})).toBeNull();
  });

  it("requires a destination for a screen banner", () => {
    expect(validateBannerCta({ ctaType: "screen" })).toMatch(/choose which pulsepay screen/i);
  });

  it("accepts a valid screen destination", () => {
    expect(validateBannerCta({ ctaType: "screen", ctaDestination: "cards" })).toBeNull();
  });

  it("rejects an unknown destination and names it", () => {
    const problem = validateBannerCta({ ctaType: "screen", ctaDestination: "airtimee" });
    expect(problem).toContain("airtimee");
    expect(problem).toMatch(/not a pulsepay destination/i);
  });

  it("rejects a hand-typed internal route", () => {
    expect(validateBannerCta({ ctaType: "screen", ctaDestination: "/airtime" })).toMatch(/not a pulsepay destination/i);
  });

  it("requires a URL for an external banner", () => {
    expect(validateBannerCta({ ctaType: "url" })).toMatch(/enter the external web address/i);
    expect(validateBannerCta({ ctaType: "url", ctaUrl: "   " })).toMatch(/enter the external web address/i);
  });

  it("accepts an https URL", () => {
    expect(validateBannerCta({ ctaType: "url", ctaUrl: "https://pulsepay.com.ng/promo" })).toBeNull();
  });

  it("rejects a malformed URL", () => {
    expect(validateBannerCta({ ctaType: "url", ctaUrl: "pulsepay.com.ng" })).toMatch(/not a valid web address/i);
  });

  it("rejects non-web schemes, including an app deep link", () => {
    expect(validateBannerCta({ ctaType: "url", ctaUrl: "javascript:alert(1)" })).toMatch(/must start with https/i);
    expect(validateBannerCta({ ctaType: "url", ctaUrl: "pulsepay://cards" })).toMatch(/must start with https/i);
    expect(validateBannerCta({ ctaType: "url", ctaUrl: "file:///etc/passwd" })).toMatch(/must start with https/i);
  });

  it("rejects an unrecognised type rather than storing it", () => {
    const problem = validateBannerCta({ ctaType: "deeplink" });
    expect(problem).toContain("ctaType must be one of");
    for (const t of BANNER_CTA_TYPES) expect(problem).toContain(t);
  });
});
