/**
 * The placeholder filter has to cover every reader of the token, not just the column.
 *
 * ## The finding
 *
 * `electricityToken.ts` was written to stop this string reaching a customer:
 *
 *     Token : 0000-0000-0000-0000-0000 | BONUS : 0000-0000-0000-0000-0000
 *
 * and `electricityToken.test.ts` proves the parser handles it. The filter was then applied at
 * exactly one of the three places the value is read — the `meter_token` column:
 *
 *     const tokenToStore = meterTokenToStore(delivery.token);   // filtered
 *     ... billPaidEmailHtml({ ..., token: delivery.token ?? null })      // RAW
 *     ... billPurchaseResponse(..., { token: delivery.token ?? null })   // RAW
 *
 * So the column stayed correctly empty, the admin trace and the in-app receipt (which read the
 * column) were clean, and the app's success screen rendered the zeros anyway — which is what a
 * customer reported, with a screenshot. A correct pure function is worth nothing at a call site that
 * does not use it.
 *
 * ## Why source assertions
 *
 * The property under test is "no caller bypasses the filter". That is a statement about the call
 * sites, and the failure mode is not a wrong answer from a function — it is a raw value handed
 * straight to a renderer. A behavioural test of `meterTokenToStore` cannot see that, which is
 * precisely how this shipped: the unit tests were green while the bug was live. Same reasoning as
 * `bill-purchase-truthful-status.test.ts`, which guards the neighbouring line for the same reason.
 *
 * The renderer assertion at the bottom is behavioural, and covers the other half: even if a caller
 * somewhere does hand the email a raw provider string, the template must not print zeros.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

import { billPaidEmailHtml } from "../email";

/** Comments stripped: they quote the raw expression on purpose and would match every pattern here. */
const source = fs
  .readFileSync(path.resolve(__dirname, "../routes/routes.ts"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^[ \t]*\/\/.*$/gm, "");

const REPORTED = "Token : 0000-0000-0000-0000-0000 | BONUS : 0000-0000-0000-0000-0000";

describe("the electricity route hands the raw provider value only to code that parses it", () => {
  it("never gives the raw value to the API response the app renders verbatim", () => {
    /*
     * The exact expression that shipped the zeros to a customer's screen. `res.token` is printed as
     * given — the app does no parsing — so this field must already be filtered.
     */
    expect(source).not.toMatch(/billPurchaseResponse\([^)]*token:\s*delivery\.token/);
    expect(source).toMatch(/billPurchaseResponse\(transaction\.id,\s*providerStatus,\s*\{\s*token:\s*tokenToStore\s*,/);
  });

  it("reads the raw value in exactly three places, every one of which parses it", () => {
    /*
     * `parseMeterToken` and `meterTokenToStore` are the filters. `billPaidEmailHtml` parses
     * internally and is deliberately given the RAW string — see the next describe block for why
     * pre-filtering it would make the email worse. A FOURTH reader is the bug returning, so the
     * count is asserted and not only the known shapes.
     */
    const raw = source.match(/delivery\.token/g) ?? [];
    expect(raw).toHaveLength(3);
    expect(source).toContain("meterTokenToStore(delivery.token)");
    expect(source).toMatch(/billPaidEmailHtml\(\{[^}]*token:\s*delivery\.token/);
  });

  it("tells the app which kind of absence it is", () => {
    /*
     * A null token means either "still pending" or "the disco sent zeros", and the app has different
     * things to say about each. Without this the success screen shows a blank where the token belongs.
     */
    expect(source).toContain("parseMeterToken(delivery.token)");
    expect(source).toMatch(/tokenPending:\s*tokenParts\.placeholder/);
  });

  it("still writes the column only when there is something usable", () => {
    /*
     * The fix must not have loosened the original guard. `null` is the honest column value for a
     * placeholder and for a pending vend alike.
     */
    expect(source).toMatch(/if\s*\(tokenToStore\)\s*\{/);
  });
});

describe("the receipt email explains a placeholder rather than printing it", () => {
  it("prints no zeros, and says the token has not been issued yet", () => {
    /*
     * Why the email is given the RAW value while the API response is given the filtered one: the
     * template distinguishes three cases, and the third is only reachable from the raw string.
     * Pre-filtering to null would collapse "the disco sent zeros" into "nothing to say" and drop
     * this paragraph — replacing a wrong token with an unexplained silence on a payment that
     * succeeded.
     */
    const html = billPaidEmailHtml({
      firstName: "Ada",
      type: "Electricity",
      amount: 1000,
      description: "Electricity Bill (IKEDC) for Meter: 04123456789",
      newBalance: 500,
      token: REPORTED,
    });
    expect(html).not.toContain("0000");
    expect(html).not.toContain("Bonus token");
    expect(html).toContain("has not issued your token yet");
  });

  it("says nothing at all when the provider sent nothing at all", () => {
    // Absence is already explained by the pending status; there is no placeholder to account for.
    const html = billPaidEmailHtml({
      firstName: "Ada",
      type: "Electricity",
      amount: 1000,
      description: "Electricity Bill (IKEDC) for Meter: 04123456789",
      newBalance: 500,
      token: null,
    });
    expect(html).not.toContain("Your meter token");
  });

  it("still shows a real token, and its bonus", () => {
    /*
     * The failure that would matter more than the one being fixed: hiding a token somebody paid for.
     * A customer who cannot read their token cannot load electricity.
     */
    const html = billPaidEmailHtml({
      firstName: "Ada",
      type: "Electricity",
      amount: 1000,
      description: "Electricity Bill (IKEDC) for Meter: 04123456789",
      newBalance: 500,
      token: "1111-2222 | 3333-4444",
    });
    expect(html).toContain("Your meter token");
    expect(html).toContain("1111-2222");
    expect(html).toContain("Bonus token");
    expect(html).toContain("3333-4444");
  });

  it("keeps a real token that merely contains long runs of zeros", () => {
    const html = billPaidEmailHtml({
      firstName: "Ada",
      type: "Electricity",
      amount: 1000,
      description: "Electricity Bill (IKEDC) for Meter: 04123456789",
      newBalance: 500,
      token: "0000-1234-0000-5678",
    });
    expect(html).toContain("0000-1234-0000-5678");
  });
});
