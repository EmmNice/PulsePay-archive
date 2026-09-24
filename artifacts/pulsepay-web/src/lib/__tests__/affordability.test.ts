import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { checkAffordability } from "../affordability";

describe("the fee-inclusive comparison this replaces", () => {
  it("refuses a package that fits but whose TOTAL does not", () => {
    const result = checkAffordability(20_950, 20_800);
    expect(result.affordable).toBe(false);
    expect(result.shortfall).toBe(150);
  });

  it("still allows it when the balance genuinely covers the total", () => {
    expect(checkAffordability(20_950, 21_000).affordable).toBe(true);
  });
});

describe("an unknown balance never blocks", () => {
  it.each([undefined, null, "", "   ", "abc", NaN, Infinity])("treats %o as unknown", (balance) => {
    const result = checkAffordability(5_000, balance as string | number | null | undefined);
    expect(result.known).toBe(false);
    expect(result.affordable).toBe(true);
    expect(result.shortfall).toBe(0);
  });

  it("treats an unstateable total as unknown too", () => {
    for (const payable of [undefined, null, NaN]) {
      expect(checkAffordability(payable as number | null | undefined, 100).known).toBe(false);
    }
  });
});

describe("the numeric string the API actually sends", () => {
  it("accepts a Postgres numeric serialised as a string", () => {
    expect(checkAffordability(5_000, "19000.00").affordable).toBe(true);
    expect(checkAffordability(25_000, "19000.00").affordable).toBe(false);
  });

  it("accepts a string payable too", () => {
    expect(checkAffordability("20950", "20800").affordable).toBe(false);
  });
});

describe("the boundary", () => {
  it("allows spending the balance down to exactly zero", () => {
    expect(checkAffordability(7_310, 7_310).affordable).toBe(true);
  });

  it("refuses one kobo more", () => {
    const result = checkAffordability(7_310.01, 7_310);
    expect(result.affordable).toBe(false);
    expect(result.shortfall).toBeCloseTo(0.01, 10);
  });

  it("does not decide a kobo-exact case on floating-point luck", () => {
    expect(checkAffordability(0.1 + 0.2, 0.3).affordable).toBe(true);
    expect(checkAffordability(1_000.1 + 2_000.2, 3_000.3).affordable).toBe(true);
  });

  it("never reports a zero shortfall when it refuses", () => {
    for (const [payable, balance] of [
      [7_310.01, 7_310],
      [20_950, 20_800],
      [0.02, 0.01],
    ]) {
      const result = checkAffordability(payable, balance);
      expect(result.affordable).toBe(false);
      expect(result.shortfall).toBeGreaterThan(0);
    }
  });

  it("does not refuse a zero or negative total", () => {
    expect(checkAffordability(0, 0).affordable).toBe(true);
    expect(checkAffordability(-5, 0).affordable).toBe(true);
  });
});

describe("web and mobile agree", () => {
  const MOBILE = path.join(
    __dirname,
    "..",
    "..",
    "..",
    "..",
    "pulsepay-mobile",
    "lib",
    "affordability.ts",
  );

  it("finds mobile's copy", () => {
    expect(fs.existsSync(MOBILE)).toBe(true);
  });

  it("shares the kobo-integer rule", () => {
    const mobile = fs.readFileSync(MOBILE, "utf8");
    expect(mobile).toMatch(/Math\.round\(naira \* 100\)/);
    const web = fs.readFileSync(path.join(__dirname, "..", "affordability.ts"), "utf8");
    expect(web).toMatch(/Math\.round\(naira \* 100\)/);
  });

  it("shares the unknown-never-blocks rule", () => {
    const mobile = fs.readFileSync(MOBILE, "utf8");
    expect(mobile).toMatch(/known: false; affordable: true/);
    const web = fs.readFileSync(path.join(__dirname, "..", "affordability.ts"), "utf8");
    expect(web).toMatch(/known: false; affordable: true/);
  });

  it("agrees on every case in a shared table", () => {
    const cases: Array<[number, number, boolean, number]> = [
      [20_950, 20_800, false, 150],
      [20_950, 21_000, true, 0],
      [7_310, 7_310, true, 0],
      [7_310.01, 7_310, false, 0.01],
      [100, 0, false, 100],
      [0, 0, true, 0],
    ];
    for (const [payable, balance, affordable, shortfall] of cases) {
      const result = checkAffordability(payable, balance);
      expect(result.affordable, `${payable} vs ${balance}`).toBe(affordable);
      expect(result.shortfall).toBeCloseTo(shortfall, 10);
    }
  });
});
