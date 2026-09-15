/**
 * Amounts that reach the ledger must be exactly the amounts that were submitted.
 *
 * Two distinct defects are covered here, both in the same family: a validation
 * that looked correct but let a malformed amount through to code that assumed it
 * was well-formed.
 *
 *   1. `NaN <= 0` is FALSE. `if (!amount || parseFloat(amount) <= 0)` therefore
 *      ACCEPTS "abc" — every numeric comparison against NaN is false, so the
 *      guard written to reject non-numeric input passed it. NaN then travelled
 *      into the funding path and became the string "NaN" against a `::numeric`
 *      column, failing mid-transaction instead of at the front door.
 *
 *   2. Amounts are persisted with `.toFixed(2)`, so ₦10.999 was silently ROUNDED
 *      to an ₦11.00 debit. The customer is charged more than the figure they
 *      submitted and nothing records that a different number was asked for;
 *      ₦10.994 rounds the other way and the recipient is short. There is no
 *      correct direction to round somebody else's money, so it is refused.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decimalPlacesOf } from "../money";

describe("decimalPlacesOf", () => {
  it("counts nothing for whole numbers", () => {
    expect(decimalPlacesOf(10)).toBe(0);
    expect(decimalPlacesOf("10")).toBe(0);
    expect(decimalPlacesOf("1000")).toBe(0);
  });

  it("counts one and two places", () => {
    expect(decimalPlacesOf("10.5")).toBe(1);
    expect(decimalPlacesOf(10.5)).toBe(1);
    expect(decimalPlacesOf("10.99")).toBe(2);
    expect(decimalPlacesOf(10.99)).toBe(2);
  });

  it("ignores trailing zeros, which carry no precision anybody meant", () => {
    // "10.50" and "10.500" are both two places of actual precision.
    expect(decimalPlacesOf("10.50")).toBe(1);
    expect(decimalPlacesOf("10.500")).toBe(1);
    expect(decimalPlacesOf("10.00")).toBe(0);
    expect(decimalPlacesOf("10.990")).toBe(2);
  });

  it("catches the amounts that would be silently rounded", () => {
    expect(decimalPlacesOf("10.999")).toBe(3);
    expect(decimalPlacesOf(10.999)).toBe(3);
    expect(decimalPlacesOf("10.994")).toBe(3);
    expect(decimalPlacesOf("0.001")).toBe(3);
    expect(decimalPlacesOf("1.23456789")).toBe(8);
  });

  it("is not fooled by float representation error", () => {
    /*
     * The reason this reads the STRING. `10.99 * 100` is 1098.9999999999998 in
     * binary floating point, so any arithmetic test has to compensate for an
     * error it introduced itself — and 0.01 cannot be represented at all.
     */
    expect(decimalPlacesOf(10.99)).toBe(2);
    expect(decimalPlacesOf(0.07)).toBe(2);
    expect(decimalPlacesOf(1.005)).toBe(3);
  });

  it("treats null, undefined and empty input as no decimals", () => {
    expect(decimalPlacesOf(null)).toBe(0);
    expect(decimalPlacesOf(undefined)).toBe(0);
    expect(decimalPlacesOf("")).toBe(0);
  });

  it("expands exponent notation instead of waving it through", () => {
    /*
     * This used to assert 0 for both, on the reasoning that there is no literal decimal
     * part to inspect and "the caller's range checks handle it". Both callers are the two
     * transfer precision gates, and their only range check is a LOWER bound — so nothing
     * handled it, and "1004.999e0" passed the gate and was debited as ₦1005.00: more than
     * the customer submitted. The exponent is applied to the mantissa's fraction now.
     */
    expect(decimalPlacesOf(1e-7)).toBe(7); // 0.0000001 — sub-kobo, must be refused
    expect(decimalPlacesOf("1E5")).toBe(0); // 100000 — a whole number, still 0
    expect(decimalPlacesOf("1.2e3")).toBe(0); // 1200
    expect(decimalPlacesOf("1004.999e0")).toBe(3); // the bypass that prompted this
  });

  it("does not throw on non-numeric input", () => {
    // Callers validate finiteness separately; this must not be the thing that
    // throws inside a request handler.
    expect(decimalPlacesOf("abc")).toBe(0);
    expect(decimalPlacesOf({})).toBe(0);
  });
});

describe("the NaN-accepting guards are gone", () => {
  const routes = readFileSync(join(import.meta.dirname, "..", "routes", "routes.ts"), "utf8");

  /**
   * Strip comments before asserting a pattern is ABSENT.
   *
   * The fix is documented in place, and that documentation necessarily quotes the
   * broken guard it replaced. A bare `not.toContain` therefore matches the
   * explanation rather than any executable code — a test that fails precisely
   * because the change was explained properly.
   */
  const codeOnly = (text: string) =>
    text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("card funding validates with Number.isFinite before trusting the amount", () => {
    const handler = codeOnly(
      routes.slice(
        routes.indexOf('app.post("/api/cards/:cardId/fund"'),
        routes.indexOf('app.post("/api/cards/:cardId/withdraw"'),
      ),
    );
    expect(handler.length).toBeGreaterThan(500);

    // The exact guard that accepted "abc": NaN <= 0 is false.
    expect(handler).not.toContain("if (!amountNgn || parseFloat(amountNgn) <= 0)");
    /*
     * `Number.isFinite(requestedFundNgn)` is now `parseCustomerAmount(amountNgn)` — a strengthening,
     * not a removal. The shared validator refuses everything the finiteness check refused, plus
     * exponent notation, plus sub-kobo precision, plus anything a money column cannot store. Its
     * behaviour is pinned in customer-amount-validation.test.ts, including a guard that no route
     * parses an amount itself.
     */
    expect(handler).toContain("parseCustomerAmount(amountNgn)");

    /*
     * And the validated value is what is USED. Re-parsing the raw body after
     * validating a different variable would reintroduce the bug while leaving the
     * guard looking correct.
     */
    expect(handler).not.toContain("parseFloat(amountNgn)");
  });

  it("internal transfers reject NaN and sub-kobo precision", () => {
    const handler = routes.slice(
      routes.indexOf('app.post("/api/transfers/internal"'),
      routes.indexOf('app.post("/api/transfers/internal"') + 4000,
    );
    /*
     * The three hand-written checks (`Number.isFinite`, `parsed <= 0`, `decimalPlacesOf > 2`) are
     * one call to `parseCustomerAmount` now. That is a strengthening, not a removal: the validator
     * refuses everything they refused, plus exponent notation — which slipped past
     * `decimalPlacesOf` and became a ₦1005.00 debit from a ₦1004.999 request — plus an upper bound
     * the route never had. Behaviour is pinned properly in customer-amount-validation.test.ts;
     * what is pinned HERE is that the route delegates rather than reimplementing.
     */
    expect(handler).toContain("parseCustomerAmount(amount)");
    // The precision refusal keeps its own code, mapped from the validator's reason rather than
    // written as a literal, so a client that special-cases AMOUNT_PRECISION still works.
    expect(handler).toContain('"TOO_PRECISE"');
    expect(handler).toContain('"AMOUNT_PRECISION"');
    // And it must not have gone back to the float path that admitted the exponent form.
    expect(handler).not.toContain("parseFloat(amount)");

    // The validation must come BEFORE the amount is used.
    const validatedAt = handler.indexOf("parseCustomerAmount(amount)");
    const usedAt = handler.indexOf("parsed.toFixed(2)");
    expect(validatedAt).toBeGreaterThan(0);
    expect(usedAt).toBeGreaterThan(validatedAt);
  });
});
