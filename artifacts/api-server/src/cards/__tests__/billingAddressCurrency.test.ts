/**
 * A naira card must not be given a Wyoming billing address.
 * ─────────────────────────────────────────────────────────────────────────────
 * Reported three times, each time as "the billing address is still wrong", and each time I looked for
 * a wrong VALUE. There was never a wrong value. The address our card issuer returns is correct and
 * real; it was being shown on cards it has nothing to do with.
 *
 * The mechanism, exactly:
 *
 *   1. The issuer puts the same five address fields on EVERY card object it returns. Captured
 *      responses across five cards, two currencies and two different cardholders all carry the
 *      identical "1603 Capitol Avenue, Cheyenne, Wyoming, 82001, US". It is the card programme's
 *      address, not a card's and not a person's.
 *   2. `readBillingAddress` gates on street and postal code being non-empty — nothing else. Both are
 *      always populated, so it always returns an address.
 *   3. The reveal route assigned it unconditionally, and both clients render on presence alone.
 *
 * The commit that introduced the feature is titled "Show the billing address registered to a USD
 * card". The USD was in the sentence and never in the code. So from day one a Verve cardholder saw a
 * US address labelled as their card's registered address, under a note claiming their payments would
 * be declined if they did not use it — a claim about an AVS check that does not exist anywhere in the
 * domestic flow.
 *
 * ## Why this file reads source text
 *
 * The rule is one conditional inside a route handler in a 17,000-line file, and the thing worth
 * pinning is not that `readBillingAddress` parses correctly — `swerv/billingAddress.test.ts` already
 * proves that, and it passed throughout the entire life of this bug. What has to be pinned is that
 * the CALLER discriminates by currency, and that neither client is still telling a customer the
 * address belongs to their specific card. Both are textual facts about code that cannot be reached
 * from a unit boundary, and the same technique already pins the freeze copy in
 * `freezeConfirmation.test.ts`.
 */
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

/**
 * The address fields as the issuer returns them — on a NAIRA card.
 *
 * This is the whole point of the fixture. The parser cannot tell this apart from the USD case,
 * because the issuer sends the identical payload for both, which is why the currency test has to
 * live in the caller.
 */
const ISSUER_ADDRESS_ON_AN_NGN_CARD = {
  address_city: "Cheyenne",
  address_state: "Wyoming",
  address_country: "US",
  address_postal_code: "82001",
  address_street: "1603 Capitol Avenue",
};

describe("the issuer gives no signal to discriminate on", () => {
  it("returns a usable address for a naira card's payload, exactly as for a dollar card's", () => {
    /*
     * Asserted, not assumed. If a future issuer change DID start omitting the address on naira cards,
     * this test failing is the notification that the route's gate has become belt-and-braces rather
     * than the only thing standing between a Verve holder and a Wyoming address.
     */
    expect(readBillingAddress(ISSUER_ADDRESS_ON_AN_NGN_CARD)).toEqual({
      street: "1603 Capitol Avenue",
      postalCode: "82001",
      city: "Cheyenne",
      state: "Wyoming",
      country: "US",
    });
  });

  it("has no currency parameter to gate on, deliberately", () => {
    // One argument. A currency test buried inside a field parser is a rule nobody finds.
    expect(readBillingAddress).toHaveLength(1);
  });
});

describe("the reveal route withholds the address for NGN", () => {
  it("assigns billingAddress through a currency test, not straight from the live read", () => {
    /*
     * The defect, as a string: `billingAddress = live?.billingAddress ?? null`.
     *
     * Matched with the assignment included so this cannot be satisfied by the identical expression
     * appearing inside the currency-gated form below — the gated line assigns via a conditional, so
     * `live?.billingAddress` is preceded by `:` and not by `=`.
     */
    expect(ROUTES).not.toMatch(/billingAddress\s*=\s*live\?\.billingAddress\s*\?\?\s*null/);
    expect(ROUTES).toContain(
      'billingAddress = card.currency === "NGN" ? null : (live?.billingAddress ?? null);',
    );
  });

  it("tests for NGN rather than allowing only USD", () => {
    /*
     * Direction matters. `currency === "USD" ? address : null` would look equivalent today and would
     * silently withhold the address from a third currency added later — and a third currency is far
     * more likely to be a foreign one that genuinely needs AVS than another domestic one. The failure
     * mode of guessing wrong should be a visible extra row, not a missing one that declines payments.
     */
    const gate = ROUTES.match(/billingAddress = card\.currency === "(\w+)" \? null/);
    expect(gate?.[1]).toBe("NGN");
  });
});

describe("no client claims the address belongs to a particular card", () => {
  /*
   * The false sentence, verbatim as it shipped in both apps: "It is the address registered to this
   * card". It is not registered to the card. It is one address for the whole programme, shared across
   * every card and every cardholder on it, so "this card" is the part that is untrue — and it is the
   * part a customer would repeat to support.
   */
  const FALSE_CLAIM = /address registered to this card/;

  it("is gone from the mobile card screen", () => {
    expect(MOBILE_CARD_SCREEN).not.toMatch(FALSE_CLAIM);
  });

  it("is gone from the web card screen", () => {
    expect(WEB_CARD_SCREEN).not.toMatch(FALSE_CLAIM);
  });

  it("no longer carries the verbose billing note in either app", () => {
    /*
     * The long explanatory paragraph ("...the billing address we hold for your dollar cards, and
     * foreign payments are declined when the address does not match") was removed as unnecessary on
     * the product owner's instruction — the app was carrying too much prose. This does NOT reopen the
     * bug this file guards: the protection that matters is that a naira card never RECEIVES this
     * address, and that lives in the reveal route above (`currency === "NGN" ? null`), not in the
     * note. The address value itself still shows for a dollar card, under a neutral label.
     */
    for (const screen of [MOBILE_CARD_SCREEN, WEB_CARD_SCREEN]) {
      expect(screen).not.toMatch(/the billing address we hold for your dollar cards/);
      expect(screen).not.toMatch(/payments are declined when the address does not match/);
    }
  });

  it("still labels the web address as the dollar-card programme's, not the customer's", () => {
    // The one concise attribution kept: the web panel heading. Enough that the address is not
    // mistaken for the customer's own, without the paragraph of explanation.
    expect(WEB_CARD_SCREEN).toContain("Billing address for dollar payments");
  });
});
