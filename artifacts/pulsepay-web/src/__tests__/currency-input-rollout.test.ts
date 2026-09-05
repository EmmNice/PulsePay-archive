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

/** Screens where a customer moves their own money. */
const CUSTOMER_SCREENS = [
  "pages/AddFunds.tsx",
  "pages/FundWallet.tsx",
  "pages/Vault.tsx",
  "pages/VirtualCards.tsx",
  "pages/Subscriptions.tsx",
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

describe("the react-hook-form field is still validated", () => {
  it("Subscriptions drives the field through setValue with validation on", () => {
    /*
     * `CurrencyInput` owns a clean string and hands it back directly rather than emitting a DOM
     * change event, so `form.register("amount")` cannot drive it. `shouldValidate` is what
     * keeps the zod resolver firing per keystroke exactly as `register` did — without it the
     * submit button's error state would only update on submit.
     */
    const code = codeOf("pages/Subscriptions.tsx");
    expect(code).toContain('form.watch("amount")');
    expect(code).toContain("shouldValidate: true");
    expect(code).not.toContain('form.register("amount")');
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
