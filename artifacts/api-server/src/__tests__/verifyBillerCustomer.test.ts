/**
 * "Whose meter is this?" — asked before the money moves.
 *
 * A meter or IUC number is a long digit string with no checksum. Paying the wrong one is
 * effectively unrecoverable: the value lands on a stranger's meter and the only remedy is
 * a dispute against a customer nobody can identify.
 *
 * The property under test is not "does it call the provider" — it is that the FOUR
 * outcomes stay distinct, because the correct behaviour for each is different and
 * collapsing any two of them causes a specific harm:
 *
 *   ok          → show the name.
 *   not_found   → warn. The number is probably mistyped. Worth interrupting for.
 *   unsupported → silent. No biller mapping, so there was nothing to ask.
 *   unavailable → silent about VALIDITY. Our outage must never render as "your meter is
 *                 wrong", and must never block a payment that would otherwise succeed.
 *
 * These are source-level assertions on the routing rules rather than a live provider
 * call: what matters is which branch each provider response lands in, and that is
 * decidable from the code.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");
const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");

const BILLS = read("psb-bills.ts");
const BILLS_CODE = stripComments(BILLS);
const ROUTES_CODE = stripComments(read("routes/routes.ts"));

describe("the four outcomes are distinct", () => {
  it("declares all four in the result type", () => {
    for (const status of ["ok", "not_found", "unsupported", "unavailable"]) {
      expect(BILLS, status).toContain(`status: "${status}"`);
    }
  });

  it("treats an unmapped biller as unsupported, not as a failure", () => {
    // No product mapping means there was nothing to ask — silence, and payment proceeds.
    const fn = BILLS_CODE.slice(BILLS_CODE.indexOf("export async function verifyBillerCustomer"));
    expect(fn).toMatch(/if \(!billerId\) return \{ status: "unsupported" \}/);
  });

  it("treats an empty customer name as not_found", () => {
    /*
     * The provider answered and named nobody. That is the mistyped-meter signal, and it
     * must not be reported as an outage — otherwise the one case worth warning about is
     * the one case that stays silent.
     */
    const fn = BILLS_CODE.slice(BILLS_CODE.indexOf("export async function verifyBillerCustomer"));
    expect(fn).toContain('if (!name) {');
    expect(fn).toMatch(/return \{ status: "not_found" \}/);
  });

  it("distinguishes a definitive provider rejection from an outage", () => {
    /*
     * `isVasDefinitiveFailure` means the provider processed the request and refused it,
     * so "no such customer" is honest. A timeout or a 500 is OUR problem and becomes
     * `unavailable` — the distinction the whole feature's honesty rests on.
     */
    const fn = BILLS_CODE.slice(BILLS_CODE.indexOf("export async function verifyBillerCustomer"));
    expect(fn).toContain("isVasDefinitiveFailure(err)");
    const at = fn.indexOf("isVasDefinitiveFailure(err)");
    expect(fn.slice(at, at + 160)).toMatch(/not_found/);
    expect(fn.slice(at, at + 240)).toMatch(/unavailable/);
  });

  it("never throws — every path returns a status", () => {
    // A verification helper that throws would take the payment screen with it.
    const fn = BILLS_CODE.slice(BILLS_CODE.indexOf("export async function verifyBillerCustomer"));
    expect(fn).toContain("catch (err");
    expect(fn).not.toMatch(/\bthrow\b/);
  });

  it("does not send an amount, so validation cannot be read as a quote", () => {
    /*
     * Some billers echo back an authoritative price for whatever amount they are given.
     * Sending one here would surface a figure that looks like a quote for a payment the
     * customer has not made yet.
     */
    const fn = BILLS_CODE.slice(
      BILLS_CODE.indexOf("export async function verifyBillerCustomer"),
      BILLS_CODE.indexOf("export async function verifyBillerCustomer") + 1400,
    );
    const call = fn.slice(fn.indexOf("validateBillerInputs("));
    expect(call.slice(0, 220)).not.toMatch(/amount:/);
  });
});

describe("the route", () => {
  const route = ROUTES_CODE.slice(
    ROUTES_CODE.indexOf('app.post("/api/bills/verify-customer"'),
    ROUTES_CODE.indexOf('app.post("/api/bills/verify-customer"') + 1600,
  );

  it("exists and is authenticated", () => {
    expect(route.length).toBeGreaterThan(50);
    expect(route).toContain("isAuthenticated");
  });

  it("calls a function the bills facade actually re-exports", () => {
    /*
     * This shipped broken once and nothing caught it. The route calls
     * `bills.verifyBillerCustomer`, but `bills.ts` is a provider-abstraction facade that
     * re-exports each capability explicitly — and the function had only been added to
     * `psb-bills.ts`. So the call was `undefined(...)`, which the route's own try/catch
     * turned into `{ status: "unavailable" }`: verification silently never ran, and every
     * source-text assertion in this file still passed because the route and the
     * implementation both existed, just not connected.
     *
     * The lesson worth encoding: for a facade, "the function exists somewhere" is not the
     * property that matters — "the facade exposes it" is.
     */
    const facade = stripComments(read("bills.ts"));
    expect(facade).toContain("verifyBillerCustomer");
    expect(facade).toMatch(/psb\.verifyBillerCustomer/);
  });

  it("is rate limited", () => {
    /*
     * It moves no money, but it is a billable provider call and an unlimited one is a way
     * to enumerate meter numbers and to burn our quota.
     */
    expect(route).toContain("financialLimiter");
  });

  it("answers 200 with a status rather than a 4xx for 'could not verify'", () => {
    /*
     * "We cannot check right now" and "this meter does not exist" need different words in
     * the client, and only the second should give a customer pause. An error status would
     * flatten both into one failure.
     */
    expect(route).toMatch(/res\.json\(outcome\)/);
    expect(route).toMatch(/status: "unavailable"/);
  });

  it("restricts the kind to the two products that have a lookup", () => {
    expect(route).toMatch(/z\.enum\(\["electricity", "cable"\]\)/);
  });
});

describe("the screens use it before paying", () => {
  const MOBILE = join(SRC, "..", "..", "pulsepay-mobile");
  const bar = stripComments(readFileSync(join(MOBILE, "components", "CustomerVerifyBar.tsx"), "utf8"));

  it("debounces, so a lookup is not spent on every prefix of the number", () => {
    expect(bar).toContain("DEBOUNCE_MS");
    expect(bar).toContain("setTimeout(");
  });

  it("discards a superseded response", () => {
    /*
     * Without this a slow lookup for the previous number lands after a fast one for the
     * new number and names the WRONG account holder beside the current digits — a
     * verification feature actively causing the error it exists to prevent.
     */
    expect(bar).toContain("token.current !== current");
  });

  it("renders nothing at all when verification is unavailable", () => {
    // Asserted as the absence of a branch: `unavailable` has no JSX of its own.
    const found = bar.indexOf("verify-found");
    const notFound = bar.indexOf("verify-not-found");
    expect(found).toBeGreaterThan(-1);
    expect(notFound).toBeGreaterThan(-1);
    expect(bar).not.toContain('testID="verify-unavailable"');
  });

  it("warns that a wrong number cannot be recovered", () => {
    // The consequence is the reason to re-read the digits, so it is stated.
    expect(bar).toMatch(/cannot be recovered/);
  });

  it("is wired into both electricity and cable", () => {
    for (const screen of ["electricity.tsx", "cable.tsx"]) {
      const src = stripComments(readFileSync(join(MOBILE, "app", screen), "utf8"));
      expect(src, screen).toContain("<CustomerVerifyBar");
      // The confirmed name is carried onto the checkout sheet.
      expect(src, screen).toContain("verifiedName");
      expect(src, screen).toMatch(/label: 'Account name'/);
    }
  });
});
