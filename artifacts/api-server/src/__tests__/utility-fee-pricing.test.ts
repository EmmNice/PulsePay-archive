import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  APPLIED_DISCOUNT_KINDS,
  customerFacingDiscountRules,
  isAppliedDiscountKind,
  parseDiscountRules,
  quoteDiscount,
} = await import("../billerDiscounts.js");

const SRC = join(import.meta.dirname, "..");
const routes = readFileSync(join(SRC, "routes", "routes.ts"), "utf8");

function routeBody(marker: string, endMarker: string): string {
  const from = routes.indexOf(marker);
  expect(from, `route not found: ${marker}`).toBeGreaterThan(-1);

  const explicit = routes.indexOf(endMarker, from);
  const nextRoute = routes.indexOf("\n  app.", from + 1);
  const bounds = [explicit, nextRoute].filter((i) => i > from);
  return routes.slice(from, bounds.length ? Math.min(...bounds) : routes.length);
}

describe("the fee is ADDED to a utility bill, never subtracted", () => {
  const cable = routeBody("api.transactions.cable.path", "api.transactions.electricity.path");
  const electricity = routeBody("api.transactions.electricity.path", "api.transactions.cable.path");

  it("cable debits base + fee", () => {
    expect(cable).toContain("addKobo(toKobo(amount), toKobo(cableConvFee))");
    expect(cable).toMatch(/debitWallet\(wallet\.id,\s*cableTotal/);
  });

  it("electricity debits base + fee", () => {
    expect(electricity).toContain("addKobo(toKobo(amount), toKobo(elecConvFee))");
    expect(electricity).toMatch(/debitWallet\(wallet\.id,\s*elecTotal/);
  });

  it("neither route subtracts anything from the amount", () => {
    expect(cable).not.toContain("subKobo");
    expect(electricity).not.toContain("subKobo");
  });

  it("neither route consults the discount table", () => {
    expect(cable).not.toContain("quoteDiscount");
    expect(cable).not.toContain("getDiscountRules");
    expect(electricity).not.toContain("quoteDiscount");
    expect(electricity).not.toContain("getDiscountRules");
  });

  it("computes in integer kobo rather than float naira", () => {
    expect(cable).toContain("koboToNumber(");
    expect(electricity).toContain("koboToNumber(");
  });

  it("refunds the TOTAL, not the base, when delivery fails", () => {
    expect(cable).toContain("refundAmount: cableTotal");
    expect(electricity).toContain("refundAmount: elecTotal");
  });
});

describe("the fee is published so a client can state the total", () => {
  const handler = routeBody('app.get("/api/bills/utility-fee"', 'app.get("/api/admin');

  it("exposes the fee to authenticated customers", () => {
    expect(handler).toContain("computeUtilityConvenienceFee(kind, biller)");
    expect(handler).toContain("isAuthenticated");
    expect(handler).toContain("res.json({ fee })");
  });

  it("names the field `fee`, not `total`", () => {
    expect(handler).not.toMatch(/res\.json\(\{\s*total/);
  });

  it("fails closed: no fee means 503, never a fee of zero", () => {
    expect(handler).toContain("503");
    expect(handler).toContain("FEE_UNAVAILABLE");
    expect(handler).not.toMatch(/catch[\s\S]{0,200}res\.json\(\{\s*fee:\s*0\s*\}\)/);
  });
});

describe("dead discount kinds cannot reach a client", () => {
  it("declares only the kinds a purchase route actually applies", () => {
    expect([...APPLIED_DISCOUNT_KINDS]).toEqual(["airtime", "data"]);
    expect(isAppliedDiscountKind("airtime")).toBe(true);
    expect(isAppliedDiscountKind("data")).toBe(true);
    expect(isAppliedDiscountKind("cable")).toBe(false);
    expect(isAppliedDiscountKind("electricity")).toBe(false);
  });

  it("strips cable and electricity from what customers are served", () => {
    const stored = parseDiscountRules(
      JSON.stringify({
        airtime: { MTN: 2 },
        data: { "mtn-1.5gb-30": 20 },
        cable: { DSTV: 200 },
        electricity: { IKEJA: 50 },
      }),
    );
    expect(stored.cable).toEqual({ DSTV: 200 });

    const served = customerFacingDiscountRules(stored);
    expect(served.airtime).toEqual({ MTN: 2 });
    expect(served.data).toEqual({ "mtn-1.5gb-30": 20 });
    expect(served.cable).toBeUndefined();
    expect(served.electricity).toBeUndefined();
  });

  it("omits an empty table rather than serving an empty object", () => {
    const served = customerFacingDiscountRules({ airtime: {}, data: { x: 5 } });
    expect(served.airtime).toBeUndefined();
    expect(served.data).toEqual({ x: 5 });
  });

  it("is what the customer endpoint actually calls", () => {
    const handler = routeBody('app.get("/api/billers/discounts"', 'app.get("/api/bills/utility-fee"');
    expect(handler).toContain("customerFacingDiscountRules(await getDiscountRules())");
  });

  it("still serves the unfiltered table to the admin editor", () => {
    const handler = routeBody('app.get("/api/admin/billers/discounts"', 'app.put("/api/admin/billers/discounts"');
    expect(handler).toContain("await getDiscountRules()");
    expect(handler).not.toContain("customerFacingDiscountRules");
  });
});

describe("the discount table still cannot express a markup", () => {
  it("drops zero and negative rules", () => {
    const parsed = parseDiscountRules(JSON.stringify({ airtime: { MTN: 0, GLO: -5, AIRTEL: 3 } }));
    expect(parsed.airtime).toEqual({ AIRTEL: 3 });
  });

  it("only ever subtracts", () => {
    const quote = quoteDiscount({
      kind: "cable",
      faceValue: 2150,
      biller: "DSTV",
      planId: "padi",
      rules: { cable: { DSTV: 200 } },
    });
    expect(quote.payable).toBe(1950);
    expect(quote.payable).toBeLessThan(quote.faceValue);
  });
});

describe("the fee reaches the ledger as its own figure", () => {
  it("records the cable fee as VAS revenue rather than folding it into the bill", () => {
    const cable = routeBody("api.transactions.cable.path", "api.transactions.electricity.path");
    expect(cable).toContain("vas_convenience_fee");
  });
});
