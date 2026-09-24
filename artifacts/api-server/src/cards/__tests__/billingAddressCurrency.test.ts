import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { readBillingAddress } from "../../payment/adapters/swerv/billingAddress.js";

const ROUTES = readFileSync(join(__dirname, "..", "..", "routes", "routes.ts"), "utf8");
const MOBILE_CARD_SCREEN = readFileSync(
  join(__dirname, "..", "..", "..", "..", "pulsepay-mobile", "app", "card-detail.tsx"),
  "utf8",
);
const WEB_CARD_SCREEN = readFileSync(
  join(__dirname, "..", "..", "..", "..", "pulsepay-web", "src", "pages", "VirtualCards.tsx"),
  "utf8",
);

const ISSUER_ADDRESS_ON_AN_NGN_CARD = {
  address_city: "Cheyenne",
  address_state: "Wyoming",
  address_country: "US",
  address_postal_code: "82001",
  address_street: "1603 Capitol Avenue",
};

describe("the issuer gives no signal to discriminate on", () => {
  it("returns a usable address for a naira card's payload, exactly as for a dollar card's", () => {
    expect(readBillingAddress(ISSUER_ADDRESS_ON_AN_NGN_CARD)).toEqual({
      street: "1603 Capitol Avenue",
      postalCode: "82001",
      city: "Cheyenne",
      state: "Wyoming",
      country: "US",
    });
  });

  it("has no currency parameter to gate on, deliberately", () => {
    expect(readBillingAddress).toHaveLength(1);
  });
});

describe("the reveal route withholds the address for NGN", () => {
  it("assigns billingAddress through a currency test, not straight from the live read", () => {
    expect(ROUTES).not.toMatch(/billingAddress\s*=\s*live\?\.billingAddress\s*\?\?\s*null/);
    expect(ROUTES).toContain(
      'billingAddress = card.currency === "NGN" ? null : (live?.billingAddress ?? null);',
    );
  });

  it("tests for NGN rather than allowing only USD", () => {
    const gate = ROUTES.match(/billingAddress = card\.currency === "(\w+)" \? null/);
    expect(gate?.[1]).toBe("NGN");
  });
});

describe("no client claims the address belongs to a particular card", () => {
  const FALSE_CLAIM = /address registered to this card/;

  it("is gone from the mobile card screen", () => {
    expect(MOBILE_CARD_SCREEN).not.toMatch(FALSE_CLAIM);
  });

  it("is gone from the web card screen", () => {
    expect(WEB_CARD_SCREEN).not.toMatch(FALSE_CLAIM);
  });

  it("no longer carries the verbose billing note in either app", () => {
    for (const screen of [MOBILE_CARD_SCREEN, WEB_CARD_SCREEN]) {
      expect(screen).not.toMatch(/the billing address we hold for your dollar cards/);
      expect(screen).not.toMatch(/payments are declined when the address does not match/);
    }
  });

  it("still labels the web address as the dollar-card programme's, not the customer's", () => {
    expect(WEB_CARD_SCREEN).toContain("Billing address for dollar payments");
  });
});
