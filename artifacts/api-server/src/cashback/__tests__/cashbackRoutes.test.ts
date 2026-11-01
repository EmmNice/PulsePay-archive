/**
 * How the purchase routes and admin settings use the cashback engine. Read from source, because
 * the property under test is what the code is allowed to read from a request.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(join(__dirname, "..", "..", rel), "utf8");
const ROUTES = read("routes/routes.ts");
const STORAGE = read("storage.ts");

function handler(marker: string): string {
  const start = ROUTES.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  return ROUTES.slice(start, ROUTES.indexOf("\n  app.", start + marker.length));
}

describe("airtime and data are charged at full price", () => {
  for (const [label, marker] of [
    ["airtime", "app.post(api.transactions.airtime.path"],
    ["data", "app.post(api.transactions.data.path"],
  ] as const) {
    it(`${label}: debits the full price through the engine and refunds the full price`, () => {
      const h = handler(marker);
      expect(h).toContain("cashbackEngine.chargeBillPurchase(storage");
      expect(h).not.toContain("storage.debitWallet(");
      expect(h).not.toMatch(/\.payable\b/); // no discounted price anywhere in the charge
      expect(h).toMatch(/refundAmount: amount,/);
    });

    it(`${label}: takes nothing about cashback from the request except the choice to spend it`, () => {
      const h = handler(marker);
      const bodyReads = [...h.matchAll(/req\.body\?\.(\w+)/g)].map((m) => m[1]);
      expect(bodyReads.filter((k) => /cash|percent|reward|rate/i.test(k!))).toEqual(["useCashback"]);
      expect(h).toMatch(/useCashback === true/);
    });

    it(`${label}: counts the choice in the idempotency fingerprint`, () => {
      expect(handler(marker).slice(0, 400)).toContain('"useCashback"');
    });
  }
});

describe("the admin percentages stay the single source of truth", () => {
  it("only finance can change them, and out-of-range values are refused before saving", () => {
    const put = handler('app.put("/api/admin/billers/discounts"');
    expect(put).toContain("isFinanceAdminMiddleware");
    expect(put.indexOf("discountRuleProblems(requested)")).toBeLessThan(put.indexOf("setDiscountRules(requested)"));
    expect(put).toContain("CASHBACK_RULES_INVALID");
    expect(put).toContain("BILLER_DISCOUNTS_UPDATE");
  });

  it("adds no second cashback settings page or percentage field", () => {
    expect(ROUTES).not.toMatch(/app\.(put|patch|post)\("\/api\/admin\/cashback\/(rules|settings|rates|percent)/);
  });
});

describe("refunds settle cashback in the same database transaction", () => {
  it("hooks every bill refund at the wallet chokepoint", () => {
    const credit = STORAGE.slice(STORAGE.indexOf("async creditWallet("), STORAGE.indexOf("const result = opts?.tx ? await run(opts.tx) : await db.transaction(run);", STORAGE.indexOf("async creditWallet(")));
    expect(credit).toContain('type === "bill_refund"');
    expect(credit).toContain("cashbackOnBillRefund(");
    expect(credit).toContain("tx,");
  });
});
