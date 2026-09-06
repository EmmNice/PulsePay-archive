/**
 * Every field where money moves goes through one component.
 *
 * ## The defect this closes
 *
 * `src/components/CurrencyInput.tsx` was written, tested by nothing, and imported by NOTHING.
 * Meanwhile every screen that takes an amount used `<Input type="number">`, which cannot
 * render thousand separators at all: a browser treats "20,000" as an invalid value for a
 * number input and silently blanks the field. So the one control where a wrong digit costs
 * money was the only place in the app that showed a figure ungrouped — frequently directly
 * beneath the same figure rendered WITH separators.
 *
 * `20000` and `200000` differ by one character in the middle of a run of zeros, which is
 * exactly where the eye does not count. `type="number"` also brings a spinner and a
 * scroll-wheel gesture that can change an amount by accident on a trackpad.
 *
 * The worst instance was the admin wallet adjustment: it credits or debits a real customer's
 * balance, and it sat under that customer's balance printed as "₦1,250,000.00" while the field
 * itself could not show a comma.
 *
 * ## Where the rollout deliberately stops
 *
 * Money-movement fields only. The remaining `type="number"` inputs in `Admin.tsx` — velocity
 * limits, the float alert threshold, the pricing-tier grid — are operator CONFIGURATION, typed
 * once and then read back from a table. They also live in dense `h-9` grid cells and
 * uncontrolled `defaultValue`/`onBlur` handlers, and `CurrencyInput` is an `h-11` row with a
 * words line beneath it. Forcing it in would misalign those grids or require inventing size
 * variants for a benefit no customer sees. That boundary is asserted below so it stays a
 * decision rather than becoming an oversight.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

const SRC = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

/**
 * The file with comments removed, for every negative assertion.
 *
 * Load-bearing: these pages now explain the `type="number"` defect in prose, so a
 * `not.toContain` over the raw text would fail on the explanation of the fix. The inverse is
 * worse — an assertion that passes because it matched a docblock has silently stopped covering
 * the code.
 */
const codeOf = (rel: string) =>
  read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

/**
 * Screens where a customer moves their own money.
 *
 * `pages/Subscriptions.tsx` was here and is not any more: it no longer has an amount field, because
 * it no longer creates subscriptions. Its dialog collected a free-text name ("Netflix, Spotify,
 * etc.") and an amount and posted no biller fields, so everything it made was charged by the engine
 * with `toWalletId: null` and vended nothing — a recurring debit that bought nothing. `billerKind`
 * is now required by the shared contract, which that form could not satisfy. See the group at the
 * bottom of this file, which asserts the field stays gone.
 */
const CUSTOMER_SCREENS = [
  "pages/AddFunds.tsx",
  "pages/FundWallet.tsx",
  "pages/Vault.tsx",
  "pages/VirtualCards.tsx",
];

/** The one place an operator moves a customer's money. */
const ADMIN_SCREEN = "pages/Admin.tsx";

describe("the component is actually used", () => {
  it.each([...CUSTOMER_SCREENS, ADMIN_SCREEN])("%s imports CurrencyInput", (rel) => {
    const src = read(rel);
    expect(src).toContain('from "@/components/CurrencyInput"');
    expect(src).toContain("<CurrencyInput");
  });

  it("the customer screens have no type=number amount inputs left", () => {
    /*
     * Absolute on these five: every `type="number"` on them was an amount. `Admin.tsx` is
     * excluded because its remaining ones are config, which the boundary test below pins.
     */
    for (const rel of CUSTOMER_SCREENS) {
      expect(codeOf(rel)).not.toContain('type="number"');
    }
  });

  it("the admin wallet adjustment specifically uses it", () => {
    // The highest-consequence amount field in the product.
    const code = codeOf(ADMIN_SCREEN);
    expect(code).toMatch(/<CurrencyInput[\s\S]{0,400}data-testid="admin-balance-input"/);
  });
});

describe("no screen hand-positions its own currency glyph any more", () => {
  it("AddFunds and Subscriptions dropped their absolutely-placed naira sign", () => {
    /*
     * Both overlaid a `<span className="absolute left-3 …">₦</span>` on a `pl-8` input. Two
     * copies of the same trick, each with its own offset, and neither aligned with the other.
     * `CurrencyInput` renders the symbol inside the field as a flex sibling.
     */
    for (const rel of ["pages/AddFunds.tsx", "pages/Subscriptions.tsx"]) {
      // Subscriptions has no amount field at all now, so this holds there trivially — kept in the
      // list because the assertion is about the trick, and the trick must not come back with one.
      expect(codeOf(rel)).not.toMatch(/absolute left-3[.\d]*\s+top-1\/2[^>]*>₦/);
    }
  });
});

describe("a non-naira field never claims naira", () => {
  const component = read("components/CurrencyInput.tsx");

  it("suppresses the words preview outside NGN", () => {
    // `amountToWords` spells naira and kobo, so a dollar amount would render "Twenty thousand
    // naira" under a field holding dollars — a confident wrong answer about what is leaving.
    expect(component).toContain('showWords && currency === "NGN"');
  });

  it("prefixes the right symbol", () => {
    expect(component).toContain('currency === "USD" ? "$" : "₦"');
  });

  it("mirrors the mobile component's prop name, so the two cannot drift", () => {
    expect(component).toContain('currency?: "NGN" | "USD"');
  });

  it("VirtualCards passes the card currency through rather than assuming naira", () => {
    const code = codeOf("pages/VirtualCards.tsx");
    // Withdrawal is denominated in the card's currency; the spend limit is always dollars.
    expect(code).toContain('currency={isUsd ? "USD" : "NGN"}');
    expect(code).toContain('currency="USD"');
  });

  it("card FUNDING stays naira even for a USD card", () => {
    /*
     * Deliberate and easy to get wrong the other way: funding debits the naira wallet and the
     * FX preview converts, so the field is NGN regardless of the card. `fundNgn` is the state
     * it feeds, and the button reads "Fund ₦…".
     */
    const src = read("pages/VirtualCards.tsx");
    expect(src).toContain("const fundNgn = parseFloat(fundAmt)");
    expect(src).toMatch(/<CurrencyInput[\s\S]{0,300}data-testid="input-fund-amount"/);
    // No currency override on that one.
    const fundBlock = src.slice(
      src.indexOf('data-testid="input-fund-amount"') - 400,
      src.indexOf('data-testid="input-fund-amount"'),
    );
    expect(fundBlock).not.toContain("currency=");
  });
});

describe("the subscriptions page collects no amount", () => {
  it("has no amount field, and no form to hold one", () => {
    /*
     * This used to assert the opposite — that the amount was driven through `setValue` with
     * `shouldValidate: true`, because `CurrencyInput` hands back a clean string rather than emitting
     * a DOM change event, so `register` could not drive it. All true, and all about a form that
     * should not have existed.
     *
     * An amount typed on this page had no biller attached to it, and a subscription with no biller
     * is debited with `toWalletId: null` and delivers nothing. So the field is not missing here, it
     * is refused: creating a recurring bill needs the provider, package and account-number flow the
     * bill screens have, and this app has no counterpart for it yet.
     *
     * If a form comes back on this page, so has the bug.
     */
    const code = codeOf("pages/Subscriptions.tsx");
    expect(code).not.toContain("<CurrencyInput");
    expect(code).not.toContain("useForm");
    expect(code).not.toContain("zodResolver");
    expect(code).not.toContain("useCreateSubscription");
  });

  it("still lets a customer stop one", () => {
    // Removing creation must not remove the only control that stops money moving.
    const code = codeOf("pages/Subscriptions.tsx");
    expect(code).toContain("useCancelSubscription");
    expect(code).toContain("ConfirmDialog");
  });
});

describe("the rollout boundary is a decision, not an oversight", () => {
  it("Admin still has config number inputs, and they are not amounts", () => {
    /*
     * If this ever reaches zero, the boundary described in this file's header has moved and the
     * header should move with it. If it grows, someone has added a new config field — fine —
     * but a new AMOUNT field would have been caught by the customer-screen test above.
     */
    const code = codeOf(ADMIN_SCREEN);
    expect(code).toContain('type="number"');
  });

  it("the two fields that are counts, not money, were left alone", () => {
    /*
     * `sortOrder` orders rows and `tokenAdjustDelta` is a number of tokens. Neither is naira,
     * and giving either a ₦ prefix and a "Twenty thousand naira" preview would be worse than
     * the ungrouped digits it replaced.
     */
    const code = codeOf(ADMIN_SCREEN);
    expect(code).toMatch(/tierForm\.sortOrder[\s\S]{0,200}type="number"|type="number"[\s\S]{0,200}tierForm\.sortOrder/);
    expect(code).toMatch(/tokenAdjustDelta[\s\S]{0,200}type="number"|type="number"[\s\S]{0,200}tokenAdjustDelta/);
  });
});
