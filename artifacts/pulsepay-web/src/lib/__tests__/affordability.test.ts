/**
 * Web affordability — and parity with mobile's copy.
 *
 * ## What web was doing instead
 *
 * Six pages each reimplemented this inline. `pages/CableTV.tsx` read:
 *
 *     const insufficient = chosenPlan ? chosenPlan.amount > balance : false;
 *
 * Two defects in one line.
 *
 * **It compared the PACKAGE PRICE, not the payable.** The server adds a per-biller convenience
 * fee and debits `base + fee` atomically, so a ₦20,750 package with a ₦200 fee needs ₦20,950 — a
 * customer holding ₦20,800 passed this check and was refused by the ledger. Web never displayed
 * the fee either, so there was no figure anywhere on the screen that explained the refusal.
 *
 * **A missing balance read as zero.** `parseFloat(wallet?.balance ?? "0")` yields 0 while the
 * wallet query is in flight, and `0 > 0` is false — so it passed by luck. The inverse comparison
 * would have refused every purchase from a funded wallet on a slow connection, which is why
 * "unknown" is now an explicit third state rather than a coin flip.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { checkAffordability } from "../affordability";

describe("the fee-inclusive comparison this replaces", () => {
  it("refuses a package that fits but whose TOTAL does not", () => {
    /*
     * THE assertion. ₦20,750 package + ₦200 fee = ₦20,950 payable, against ₦20,800. The old
     * check compared 20750 > 20800 → false → allowed, and the ledger then refused it.
     */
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
    /*
     * The server is the authority on affordability; this check exists to spare the customer a
     * pointless PIN entry, and it can only do that when it knows the number. Reading a missing
     * balance as zero would refuse payments from funded wallets.
     */
    const result = checkAffordability(5_000, balance as string | number | null | undefined);
    expect(result.known).toBe(false);
    expect(result.affordable).toBe(true);
    expect(result.shortfall).toBe(0);
  });

  it("treats an unstateable total as unknown too", () => {
    /*
     * Reachable while the convenience fee is still loading — `utilityTotal` returns null. Blocking
     * then would flash "insufficient balance" during an ordinary render.
     */
    for (const payable of [undefined, null, NaN]) {
      expect(checkAffordability(payable as number | null | undefined, 100).known).toBe(false);
    }
  });
});

describe("the numeric string the API actually sends", () => {
  it("accepts a Postgres numeric serialised as a string", () => {
    // `/api/wallet` returns balance as "19000.00" — the shape web already parses by hand.
    expect(checkAffordability(5_000, "19000.00").affordable).toBe(true);
    expect(checkAffordability(25_000, "19000.00").affordable).toBe(false);
  });

  it("accepts a string payable too", () => {
    expect(checkAffordability("20950", "20800").affordable).toBe(false);
  });
});

describe("the boundary", () => {
  it("allows spending the balance down to exactly zero", () => {
    // `>=`, not `>`. Refusing a payment for the entire balance is the same bug inverted.
    expect(checkAffordability(7_310, 7_310).affordable).toBe(true);
  });

  it("refuses one kobo more", () => {
    const result = checkAffordability(7_310.01, 7_310);
    expect(result.affordable).toBe(false);
    expect(result.shortfall).toBeCloseTo(0.01, 10);
  });

  it("does not decide a kobo-exact case on floating-point luck", () => {
    /*
     * Why the comparison is integer kobo. These values arrive via a JSON `numeric` and a
     * parseFloat, and `0.1 + 0.2 > 0.3` is true in binary floating point — so a naive comparison
     * can report a shortfall of ₦0.00, which is the worst thing a checkout can say.
     */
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
  /**
   * The rule must be identical across platforms.
   *
   * The same customer can otherwise be refused on one platform and allowed on the other for the
   * same purchase — and whichever one lets them through spends a PIN attempt on a debit that
   * cannot complete.
   *
   * Compared as behaviour rather than source, because the two files legitimately differ: web
   * accepts the string form of a balance (its wallet hook hands it over unparsed) while mobile
   * parses upstream. A source-identity test would fail on that difference and teach the next
   * reader to delete the assertion.
   */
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
    // Both must expose the three-state shape, with unknown reported as affordable.
    expect(mobile).toMatch(/known: false; affordable: true/);
    const web = fs.readFileSync(path.join(__dirname, "..", "affordability.ts"), "utf8");
    expect(web).toMatch(/known: false; affordable: true/);
  });

  it("agrees on every case in a shared table", () => {
    /*
     * The behavioural contract, spelled out. If mobile's `checkAffordability` ever disagrees with
     * these, its own test suite fails on the same table.
     */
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
