import { describe, expect, it } from "vitest";
import {
  parseDiscountRules,
  quoteDiscount,
  type DiscountRules,
} from "../billerDiscounts.js";

const RULES: DiscountRules = {
  airtime: { MTN: 2, AIRTEL: 3 },
  data: { "mtn-1.5gb-30": 20 },
  cable: { DSTV: 50, "DSTV:compact": 75 },
  electricity: { IKEJA: 10 },
};

describe("airtime — percent per network", () => {
  it("applies the network's own rate and delivers the full face value", () => {
    const q = quoteDiscount({ kind: "airtime", faceValue: 1000, biller: "MTN", rules: RULES });
    expect(q.faceValue).toBe(1000);
    expect(q.discount).toBe(20);
    expect(q.payable).toBe(980);
    expect(q.percent).toBe(2);
  });

  it("rates differ per network", () => {
    const airtel = quoteDiscount({ kind: "airtime", faceValue: 1000, biller: "AIRTEL", rules: RULES });
    expect(airtel.discount).toBe(30);
    expect(airtel.payable).toBe(970);
  });

  it("charges face value for a network with no rule", () => {
    const q = quoteDiscount({ kind: "airtime", faceValue: 500, biller: "GLO", rules: RULES });
    expect(q.discount).toBe(0);
    expect(q.payable).toBe(500);
    expect(q.percent).toBeNull();
  });

  it("matches the network however it is cased or punctuated", () => {
    for (const biller of ["MTN", "mtn", "Mtn", " mtn "]) {
      expect(quoteDiscount({ kind: "airtime", faceValue: 100, biller, rules: RULES }).discount, biller).toBe(2);
    }
  });

  it("keeps the kobo — 2% of ₦1,050 is ₦21.00, not ₦20.99", () => {
    const q = quoteDiscount({ kind: "airtime", faceValue: 1050, biller: "MTN", rules: RULES });
    expect(q.discount).toBe(21);
    expect(q.payable).toBe(1029);
  });

  it("sums back to the face value exactly, at awkward amounts", () => {
    for (const amount of [50, 99, 101, 333, 777, 1234.56, 9999.99]) {
      const q = quoteDiscount({ kind: "airtime", faceValue: amount, biller: "AIRTEL", rules: RULES });
      expect(q.discount + q.payable, String(amount)).toBeCloseTo(q.faceValue, 2);
    }
  });
});

describe("data, cable and electricity — flat naira", () => {
  it("takes a flat amount off a data plan", () => {
    const q = quoteDiscount({
      kind: "data",
      faceValue: 1200,
      biller: "MTN",
      planId: "mtn-1.5gb-30",
      rules: RULES,
    });
    expect(q.discount).toBe(20);
    expect(q.payable).toBe(1180);
    expect(q.percent).toBeNull();
  });

  it("prefers a plan-specific rule over the biller-wide one", () => {
    const q = quoteDiscount({ kind: "cable", faceValue: 5000, biller: "DSTV", planId: "compact", rules: RULES });
    expect(q.discount).toBe(75);
  });

  it("falls back to the biller-wide rule when the plan has none", () => {
    const q = quoteDiscount({ kind: "cable", faceValue: 5000, biller: "DSTV", planId: "yanga", rules: RULES });
    expect(q.discount).toBe(50);
  });

  it("discounts electricity by disco", () => {
    const q = quoteDiscount({ kind: "electricity", faceValue: 2000, biller: "IKEJA", rules: RULES });
    expect(q.discount).toBe(10);
    expect(q.payable).toBe(1990);
  });

  it("charges face value for a biller with no rule", () => {
    const q = quoteDiscount({ kind: "electricity", faceValue: 2000, biller: "EKO", rules: RULES });
    expect(q.discount).toBe(0);
    expect(q.payable).toBe(2000);
  });
});

describe("the clamps — where a bad rule would cost real money", () => {
  it("never lets a flat discount reach the face value", () => {
    const q = quoteDiscount({ kind: "electricity", faceValue: 10, biller: "IKEJA", rules: RULES });
    expect(q.payable).toBeGreaterThan(0);
    expect(q.discount).toBeLessThan(q.faceValue);
    expect(q.discount + q.payable).toBeCloseTo(10, 2);
  });

  it("never produces a negative payable from an oversized flat rule", () => {
    const q = quoteDiscount({
      kind: "data",
      faceValue: 5,
      planId: "mtn-1.5gb-30",
      rules: { data: { "mtn-1.5gb-30": 500 } },
    });
    expect(q.payable).toBeGreaterThan(0);
    expect(q.discount).toBeLessThan(5);
  });

  it("clamps a percentage above 100", () => {
    const q = quoteDiscount({ kind: "airtime", faceValue: 1000, biller: "MTN", rules: { airtime: { MTN: 200 } } });
    expect(q.percent).toBe(100);
    expect(q.payable).toBeGreaterThan(0);
  });

  it("ignores a negative rule rather than surcharging", () => {
    const q = quoteDiscount({ kind: "airtime", faceValue: 1000, biller: "MTN", rules: { airtime: { MTN: -5 } } });
    expect(q.discount).toBe(0);
    expect(q.payable).toBe(1000);
  });

  it("is total — no input produces NaN or throws", () => {
    for (const faceValue of [0, -100, NaN, Infinity]) {
      const q = quoteDiscount({ kind: "airtime", faceValue, biller: "MTN", rules: RULES });
      expect(Number.isFinite(q.payable), String(faceValue)).toBe(true);
      expect(Number.isFinite(q.discount)).toBe(true);
      expect(q.discount).toBe(0);
    }
  });

  it("charges face value when there are no rules at all", () => {
    const q = quoteDiscount({ kind: "airtime", faceValue: 1000, biller: "MTN" });
    expect(q.discount).toBe(0);
    expect(q.payable).toBe(1000);
  });
});

describe("parsing the stored rules", () => {
  it("reads a well-formed payload", () => {
    const rules = parseDiscountRules(JSON.stringify({ airtime: { MTN: 2 }, data: { x: 5 } }));
    expect(rules.airtime).toEqual({ MTN: 2 });
    expect(rules.data).toEqual({ x: 5 });
  });

  it("accepts numeric strings, which is what an admin form posts", () => {
    const rules = parseDiscountRules(JSON.stringify({ airtime: { MTN: "2.5" } }));
    expect(rules.airtime).toEqual({ MTN: 2.5 });
  });

  it("drops zero and negative entries — absence IS 'no discount'", () => {
    const rules = parseDiscountRules(JSON.stringify({ airtime: { MTN: 0, AIRTEL: -3, GLO: 1 } }));
    expect(rules.airtime).toEqual({ GLO: 1 });
  });

  it("treats anything malformed as no discounts rather than throwing", () => {
    for (const raw of [null, undefined, "", "not json", "[]", '"string"', "42"]) {
      expect(parseDiscountRules(raw as string), String(raw)).toEqual({});
    }
  });

  it("ignores unknown kinds and non-object tables", () => {
    const rules = parseDiscountRules(JSON.stringify({ airtime: [1, 2], betting: { x: 5 } }));
    expect(rules).toEqual({});
  });
});
