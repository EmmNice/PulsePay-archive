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

  it("never reads an amount back out of validation, so it cannot become a quote", () => {
    /*
     * ── WHAT THIS TEST USED TO SAY, AND WHY IT CHANGED ────────────────────────
     *
     * It asserted that NO amount is sent, for a good reason: some billers echo back an authoritative
     * price for whatever they are given, and surfacing that would look like a quote for a payment the
     * customer has not made.
     *
     * 9PSB's electricity billers mark `amount` mandatory and refuse the lookup without it —
     * `400 "amount is required"`. So not sending one did not protect the customer from a phantom
     * quote; it meant no meter could be identified at all, and the refusal was shown to them as
     * "we could not find this meter number" on a meter that was perfectly valid.
     *
     * The guarantee was never really "send no amount" — it was "no figure from validation may reach
     * the customer as a price". That is asserted directly now, which is stricter than the old form:
     * the old one would have passed a version that sent no amount and then rendered an echoed one.
     */
    const fn = BILLS_CODE.slice(
      BILLS_CODE.indexOf("export async function verifyBillerCustomer"),
      BILLS_CODE.indexOf("export async function verifyBillerCustomer") + 2600,
    );

    // An amount IS sent, because their validator will not answer without one.
    const call = fn.slice(fn.indexOf("validateBillerInputs("));
    expect(call.slice(0, 400)).toMatch(/amount:/);

    // And nothing reads a figure back out of the response.
    const body = fn.slice(fn.indexOf("validateBillerInputs("), fn.indexOf("catch (err"));
    expect(body).toMatch(/customerName/);
    expect(body).not.toMatch(/validated\.amount/);
  });

  it("does not report our own malformed request as the customer's bad meter", () => {
    /*
     * A `400` from this provider means two unrelated things: "Invalid Account number" is about the
     * customer, "itemId is required" is about us. Both used to become `not_found` — an alarming, false
     * statement about the customer's details caused by a field we forgot — and because `not_found` is
     * an answer rather than a shrug, it also stopped the chain before the fallback could be asked.
     */
    const fn = BILLS_CODE.slice(BILLS_CODE.indexOf("export async function verifyBillerCustomer"));
    expect(fn).toContain("isVasMalformedRequest(err)");
    const at = fn.indexOf("isVasMalformedRequest(err)");
    expect(fn.slice(at, at + 400)).toMatch(/status: "unsupported"/);
    // And it is checked BEFORE the definitive-failure branch, or it could never be reached.
    expect(at).toBeLessThan(fn.indexOf("isVasDefinitiveFailure(err)"));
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

  it("restricts the kind to the products that have a lookup", () => {
    /*
     * Broadband joined the list. It is the same hazard as a meter — an identifier with no
     * checksum where paying the wrong one is unrecoverable — and it was the one bill
     * destination shipping without a lookup, which is why the only broadband failures ever
     * reported were nonexistent Smile account numbers rejected AFTER the debit.
     *
     * Asserted as an exact enum rather than "contains broadband": the point is that airtime
     * and data are still absent. For those the phone number IS the destination, so a lookup
     * would spend a billable provider call to learn nothing.
     */
    expect(route).toMatch(/z\.enum\(\["electricity", "cable", "broadband"\]\)/);
  });
});

describe("broadband is verified before the debit, not after", () => {
  const bills = stripComments(read("bills.ts"));

  it("accepts broadband in the facade's own signature", () => {
    /*
     * The facade is where this has to be widened. `psb-bills.ts` having a function is not the
     * property that matters — see the note above about `undefined(...)`.
     */
    expect(bills).toMatch(/kind: VerifiableBillKind/);
    expect(bills).toMatch(/VerifiableBillKind = "electricity" \| "cable" \| "broadband"/);
  });

  it("does not ask 9PSB about broadband", () => {
    /*
     * 9PSB's VAS catalogue carries neither Smile nor Spectranet — the same fact that made a
     * separate broadband screen necessary, because the data screen infers the network from a
     * phone number via 9PSB and there is no number that produces "Smile".
     *
     * So asking it would either resolve no biller id or, worse, resolve the wrong biller's and
     * confirm a name against a provider nobody is about to pay.
     */
    const fn = bills.slice(bills.indexOf("export async function verifyBillerCustomer"));
    const psbBranch = fn.slice(fn.indexOf("psb: ()"), fn.indexOf("vtpass: async"));
    expect(psbBranch).toContain('kind === "broadband"');
    expect(psbBranch).toContain('status: "unsupported"');
  });

  it("checks the account BEFORE the wallet is debited", () => {
    /*
     * The whole point. `needsValidation` is honoured inside `deliverBill`, which runs after the
     * debit — it would make this a cheaper failure, not a prevented one. The customer's money
     * must not move for a typo the provider would have caught for free.
     *
     * Asserted as an ORDERING, because "the call exists" would pass just as happily with the
     * check sitting uselessly after the debit.
     */
    const route = ROUTES_CODE.slice(ROUTES_CODE.indexOf("const isBroadband = !!input.provider"));
    const handler = route.slice(0, route.indexOf("delivery.status === \"refunded\""));
    const check = handler.indexOf("BROADBAND_ACCOUNT_NOT_FOUND");
    const debit = handler.indexOf("storage.debitWallet");
    expect(check).toBeGreaterThan(-1);
    expect(debit).toBeGreaterThan(-1);
    expect(check).toBeLessThan(debit);
  });

  it("refuses only on not_found, never on an outage", () => {
    /*
     * `unavailable` and `unsupported` mean WE could not check. Refusing on those turns a
     * verification outage into a broadband outage and blocks customers whose account numbers are
     * correct — and VTpass really does answer "BILLER NOT REACHEABLE AT THIS POINT" for
     * Spectranet in sandbox, so this is not hypothetical.
     */
    const route = ROUTES_CODE.slice(ROUTES_CODE.indexOf("const isBroadband = !!input.provider"));
    const guard = route.slice(route.indexOf("if (isBroadband) {"), route.indexOf("getOrCreateWallet"));
    expect(guard).toContain('check.status === "not_found"');
    expect(guard).not.toContain('check.status === "unavailable"');
    expect(guard).not.toContain('check.status === "unsupported"');
  });

  it("cannot throw its way past the guard into a debit", () => {
    /*
     * A lookup that rejects must degrade to "could not check" and let the purchase proceed. Left
     * unhandled it would escape into `respondToDebitFailure` and read as a failed payment — an
     * outage in a read-only check reported to the customer as their transfer failing.
     */
    const route = ROUTES_CODE.slice(ROUTES_CODE.indexOf("const isBroadband = !!input.provider"));
    const guard = route.slice(route.indexOf("if (isBroadband) {"), route.indexOf("getOrCreateWallet"));
    expect(guard).toMatch(/\.catch\(/);
    expect(guard).toMatch(/status: "unavailable"/);
  });

  it("tells the customer they were not charged", () => {
    /*
     * The message this replaces was "Request failed (502)". A customer who saw that learned
     * neither what was wrong nor whether their money was gone, so they retried — with the same
     * wrong number.
     */
    const route = ROUTES_CODE.slice(ROUTES_CODE.indexOf("const isBroadband = !!input.provider"));
    const guard = route.slice(route.indexOf("if (isBroadband) {"), route.indexOf("getOrCreateWallet"));
    expect(guard).toMatch(/not been charged/);
    expect(guard).toContain("422");
  });
});

describe("the broadband screen", () => {
  const MOBILE = join(SRC, "..", "..", "pulsepay-mobile");
  const screen = stripComments(readFileSync(join(MOBILE, "app", "broadband.tsx"), "utf8"));
  const bar = stripComments(readFileSync(join(MOBILE, "components", "CustomerVerifyBar.tsx"), "utf8"));

  it("verifies the account and shows the holder's name at checkout", () => {
    expect(screen).toContain("<CustomerVerifyBar");
    expect(screen).toMatch(/kind="broadband"/);
    expect(screen).toMatch(/label: 'Account name'/);
  });

  it("keeps letters in the identifier", () => {
    /*
     * Spectranet issues alphanumeric customer IDs. The bar's digits-only default would strip the
     * letters, send a truncated identifier, and then report the customer's CORRECT ID as not
     * found — the component causing the exact error it exists to prevent.
     */
    expect(screen).toMatch(/identifier="alphanumeric"/);
    expect(bar).toMatch(/\[\^A-Za-z0-9\]/);
  });

  it("keys the lookup on the provider alone, not the chosen bundle", () => {
    /*
     * `serviceIdFor` reads only the half before the colon, so including the plan id would
     * re-spend a billable provider call every time the customer changed bundle — for an answer
     * that cannot differ.
     */
    expect(screen).toMatch(/productKey=\{provider\}/);
  });

  it("blocks the pay button on not_found and says why on the button itself", () => {
    /*
     * A disabled commit control that still reads "Pay ₦1,000" is the state that makes a customer
     * conclude the screen is broken. The rejection is named, not merely enforced.
     */
    expect(screen).toContain("accountRejected");
    expect(screen).toMatch(/verifyState === 'not_found'/);
    expect(screen).toMatch(/Check your account number/);
    // And the reason is reached BEFORE the price, or the button would still offer to pay.
    expect(screen.indexOf("Check your account number")).toBeLessThan(
      screen.indexOf("`Pay ₦${chargeAmount.toLocaleString()}`"),
    );
  });

  it("does not block on an outage", () => {
    // Only `not_found` gates. `unavailable` had no opinion about the number.
    expect(screen).not.toMatch(/verifyState === 'unavailable'/);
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
