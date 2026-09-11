/**
 * A banner's tap target is validated before it is stored.
 *
 * The old field was free text with an `https://...` placeholder, and the app fed whatever it held to
 * `Linking.openURL`. So the two things that could not be caught were the two things operators
 * actually did: typing an internal route (which silently did nothing), and leaving it blank on a
 * banner that was meant to be a link.
 */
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
      // Ids are stable identifiers, not routes — a slash here means somebody stored a path.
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
    /*
     * Advisory only — the admin screen warns the operator that a campaign lands on a gate. Nothing in
     * the banner path enforces these; the screens do, which is why the flags may be wrong-but-harmless
     * and a missing flag is not a security hole.
     */
    expect(findBannerDestination("cards")?.entersCardSection).toBe(true);
    expect(findBannerDestination("card_create")?.requiresKyc).toBe(true);
  });

  it("excludes destinations that cannot work from a banner", () => {
    const ids = BANNER_DESTINATIONS.map((d) => d.id);
    /*
     * Detail screens need a record id a banner has no way to supply, and auth screens are a dead end
     * for the signed-in customer who is the only person who ever sees a banner.
     */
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
    // The exact mistake the old free-text field invited.
    expect(isBannerDestinationId("/airtime")).toBe(false);
    expect(isBannerDestinationId(42)).toBe(false);
    expect(isBannerDestinationId(null)).toBe(false);
  });
});

describe("validateBannerCta", () => {
  it("allows a non-clickable announcement", () => {
    // The one case where neither a destination nor a URL is required.
    expect(validateBannerCta({ ctaType: "none" })).toBeNull();
    expect(validateBannerCta({})).toBeNull(); // absent type defaults to none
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
    /*
     * "Do not allow arbitrary internal routes to be entered manually" — enforced, not just documented.
     * A route is not a catalogue id, so it fails as an unknown destination.
     */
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
    /*
     * `javascript:` is the obvious hazard. `pulsepay://` is the subtle one: it is a way to reach an
     * internal screen while bypassing the catalogue, which is exactly what the closed list exists to
     * prevent — so the external field must not become a back door into internal navigation.
     */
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
