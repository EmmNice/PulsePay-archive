import { describe, it, expect } from "vitest";

import { subscriptionChargeDisplay as web } from "@/lib/subscriptionCharge";
import { subscriptionChargeDisplay as mobile } from "../../../pulsepay-mobile/lib/subscriptionsLogic";

const money = (n: number) =>
  `\u20A6${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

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
    const shown = web(REPORTED, money);
    expect(shown.headline).toContain("4,600.00");
    expect(shown.caption).toContain("4,400.00");
    expect(shown.caption).toContain("200.00");
  });

  it("describes the figure as expected rather than promising it", () => {
    expect(web(REPORTED, money).caption).toMatch(/^Expected:/);
  });

  it("falls back to one unqualified figure with no caption when there is no fee", () => {
    for (const row of [{ amount: "4400.00" }, { ...REPORTED, displayConvenienceFee: "0.00" }]) {
      expect(web(row, money)).toEqual({ headline: "\u20A64,400.00", caption: null });
    }
  });
});

describe("web and mobile agree, row for row", () => {
  it.each(CASES)("%s", (_label, row) => {
    expect(web(row as any, money)).toEqual(mobile(row as any, money));
  });

  it("has cases at all, and they exercise both branches", () => {
    const results = CASES.map(([, row]) => web(row as any, money));
    expect(results.some((r) => r.caption !== null)).toBe(true);
    expect(results.some((r) => r.caption === null)).toBe(true);
  });
});

describe("the customer page renders it", () => {
  it("shows the breakdown rather than the raw stored amount", async () => {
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
