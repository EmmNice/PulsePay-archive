/**
 * The subscription price says what it is, and says the same thing on both clients.
 *
 * ## The reported defect
 *
 * The subscription card showed ₦4,400.00 and the billing history for the same subscription showed
 * ₦4,600.00. Both figures were real:
 *
 *   ₦4,400  `subscriptions.amount` — the stored PACKAGE price.
 *   ₦4,600  what was debited: the package plus the ₦200 `vas_convenience_fees` convenience fee that
 *           the api-server's `priceRecurringCharge` adds to every cable/electricity cycle.
 *
 * Neither was labelled, so a customer read one number above another and had no way to reconcile
 * them. The fix labels each figure rather than forcing them together — forcing would either hide a
 * fee that was really paid or misstate what the package costs.
 *
 * ## Why this test runs BOTH implementations
 *
 * `lib/subscriptionCharge.ts` here and `subscriptionChargeDisplay` in
 * `pulsepay-mobile/lib/subscriptionsLogic.ts` are deliberate copies — there is no shared runtime
 * package between the clients, which is the same reason the six pairs in
 * `webMobileLogicParity.test.ts` are copies. The property that matters is that the SAME subscription
 * shows the same money on either client, so both are imported and run against one table. A
 * source-text comparison would be easier and would be wrong: the copies may legitimately differ in
 * ways that do not change the answer.
 */
import { describe, it, expect } from "vitest";

import { subscriptionChargeDisplay as web } from "@/lib/subscriptionCharge";
import { subscriptionChargeDisplay as mobile } from "../../../pulsepay-mobile/lib/subscriptionsLogic";

/** Both clients format money with kobo, so a fixed formatter is enough to compare the wording. */
const money = (n: number) =>
  `\u20A6${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The reported row. */
const REPORTED = {
  amount: "4400.00",
  displayConvenienceFee: "200.00",
  displayExpectedTotal: "4600.00",
};

const CASES: Array<[string, Record<string, unknown>]> = [
  ["the reported ₦4,400 + ₦200 = ₦4,600 row", REPORTED],
  ["an older server that sends no fee fields", { amount: "4400.00" }],
  [
    "an explicit absence of a fee",
    { amount: "4400.00", displayConvenienceFee: null, displayExpectedTotal: null },
  ],
  ["a zero fee, should the server ever send one", { ...REPORTED, displayConvenienceFee: "0.00" }],
  ["a negative fee", { ...REPORTED, displayConvenienceFee: "-200.00" }],
  ["an unparseable total", { ...REPORTED, displayExpectedTotal: "abc" }],
  ["an unparseable stored amount", { ...REPORTED, amount: "abc" }],
  ["a zero stored amount", { ...REPORTED, amount: "0" }],
  ["only the total, without the fee", { amount: "4400.00", displayExpectedTotal: "4600.00" }],
  ["only the fee, without the total", { amount: "4400.00", displayConvenienceFee: "200.00" }],
  ["numbers rather than numeric strings", { amount: 4400, displayConvenienceFee: 200, displayExpectedTotal: 4600 }],
];

describe("the price presentation", () => {
  it("leads with the total and names the package price and the fee", () => {
    expect(web(REPORTED, money)).toEqual({
      headline: "\u20A64,600.00",
      caption: "Expected: \u20A64,400.00 package + \u20A6200.00 fee",
    });
  });

  it("keeps both real figures on screen rather than reconciling them into one", () => {
    /*
     * The whole approach, asserted directly. ₦4,400 as the charge would hide a fee the customer
     * paid; ₦4,600 as the package price would misstate the package.
     */
    const shown = web(REPORTED, money);
    expect(shown.headline).toContain("4,600.00");
    expect(shown.caption).toContain("4,400.00");
    expect(shown.caption).toContain("200.00");
  });

  it("describes the figure as expected rather than promising it", () => {
    /*
     * Not hedging for its own sake. For cable and data the engine re-prices the package from the
     * provider's catalogue each cycle and never writes the new base back to the row, so the stored
     * amount is last cycle's base — and the fee is a live control an operator can change.
     */
    expect(web(REPORTED, money).caption).toMatch(/^Expected:/);
  });

  it("falls back to one unqualified figure with no caption when there is no fee", () => {
    // Including the empty-caption trap: a rendered blank line is its own small defect.
    for (const row of [{ amount: "4400.00" }, { ...REPORTED, displayConvenienceFee: "0.00" }]) {
      expect(web(row, money)).toEqual({ headline: "\u20A64,400.00", caption: null });
    }
  });
});

describe("web and mobile agree, row for row", () => {
  it.each(CASES)("%s", (_label, row) => {
    /*
     * The property this file exists for. The same subscription must not quote two different amounts
     * depending on which client the customer opened — the figures are money, and a customer
     * comparing the app with the browser would be right to distrust both.
     */
    expect(web(row as any, money)).toEqual(mobile(row as any, money));
  });

  it("has cases at all, and they exercise both branches", () => {
    // A parity sweep over an empty table passes forever.
    const results = CASES.map(([, row]) => web(row as any, money));
    expect(results.some((r) => r.caption !== null)).toBe(true);
    expect(results.some((r) => r.caption === null)).toBe(true);
  });
});

describe("the customer page renders it", () => {
  it("shows the breakdown rather than the raw stored amount", async () => {
    /*
     * A correct helper is worth nothing if the page calls something else, which is exactly how the
     * unlabelled ₦4,400 survived: the figure was `Number(sub.amount).toLocaleString()`, inline.
     */
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const page = readFileSync(join(import.meta.dirname, "..", "pages", "Subscriptions.tsx"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, " ");
    expect(page).toContain("subscriptionChargeDisplay(sub, formatNaira)");
    expect(page).toContain("charge.headline");
    expect(page).toContain("charge.caption");
    expect(page).not.toContain("Number(sub.amount).toLocaleString()");
  });
});
