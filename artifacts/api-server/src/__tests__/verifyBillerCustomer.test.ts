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
    const fn = BILLS_CODE.slice(BILLS_CODE.indexOf("export async function verifyBillerCustomer"));
    expect(fn).toMatch(/if \(!billerId\) return \{ status: "unsupported" \}/);
  });

  it("treats an empty customer name as not_found", () => {
    const fn = BILLS_CODE.slice(BILLS_CODE.indexOf("export async function verifyBillerCustomer"));
    expect(fn).toContain('if (!name) {');
    expect(fn).toMatch(/return \{ status: "not_found" \}/);
  });

  it("distinguishes a definitive provider rejection from an outage", () => {
    const fn = BILLS_CODE.slice(BILLS_CODE.indexOf("export async function verifyBillerCustomer"));
    expect(fn).toContain("isVasDefinitiveFailure(err)");
    const at = fn.indexOf("isVasDefinitiveFailure(err)");
    expect(fn.slice(at, at + 160)).toMatch(/not_found/);
    expect(fn.slice(at, at + 240)).toMatch(/unavailable/);
  });

  it("never throws — every path returns a status", () => {
    const fn = BILLS_CODE.slice(BILLS_CODE.indexOf("export async function verifyBillerCustomer"));
    expect(fn).toContain("catch (err");
    expect(fn).not.toMatch(/\bthrow\b/);
  });

  it("never reads an amount back out of validation, so it cannot become a quote", () => {
    const fn = BILLS_CODE.slice(
      BILLS_CODE.indexOf("export async function verifyBillerCustomer"),
      BILLS_CODE.indexOf("export async function verifyBillerCustomer") + 2600,
    );

    const call = fn.slice(fn.indexOf("validateBillerInputs("));
    expect(call.slice(0, 400)).toMatch(/amount:/);

    const body = fn.slice(fn.indexOf("validateBillerInputs("), fn.indexOf("catch (err"));
    expect(body).toMatch(/customerName/);
    expect(body).not.toMatch(/validated\.amount/);
  });

  it("does not report our own malformed request as the customer's bad meter", () => {
    const fn = BILLS_CODE.slice(BILLS_CODE.indexOf("export async function verifyBillerCustomer"));
    expect(fn).toContain("isVasMalformedRequest(err)");
    const at = fn.indexOf("isVasMalformedRequest(err)");
    expect(fn.slice(at, at + 400)).toMatch(/status: "unsupported"/);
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
    const facade = stripComments(read("bills.ts"));
    expect(facade).toContain("verifyBillerCustomer");
    expect(facade).toMatch(/psb\.verifyBillerCustomer/);
  });

  it("is rate limited", () => {
    expect(route).toContain("financialLimiter");
  });

  it("answers 200 with a status rather than a 4xx for 'could not verify'", () => {
    expect(route).toMatch(/res\.json\(outcome\)/);
    expect(route).toMatch(/status: "unavailable"/);
  });

  it("restricts the kind to the products that have a lookup", () => {
    expect(route).toMatch(/z\.enum\(\["electricity", "cable", "broadband"\]\)/);
  });
});

describe("broadband is verified before the debit, not after", () => {
  const bills = stripComments(read("bills.ts"));

  it("accepts broadband in the facade's own signature", () => {
    expect(bills).toMatch(/kind: VerifiableBillKind/);
    expect(bills).toMatch(/VerifiableBillKind = "electricity" \| "cable" \| "broadband"/);
  });

  it("does not ask 9PSB about broadband", () => {
    const fn = bills.slice(bills.indexOf("export async function verifyBillerCustomer"));
    const psbBranch = fn.slice(fn.indexOf("psb: ()"), fn.indexOf("flutterwave: async"));
    expect(psbBranch).toContain('kind === "broadband"');
    expect(psbBranch).toContain('status: "unsupported"');
  });

  it("checks the account BEFORE the wallet is debited", () => {
    const route = ROUTES_CODE.slice(ROUTES_CODE.indexOf("const isBroadband = !!input.provider"));
    const handler = route.slice(0, route.indexOf("delivery.status === \"refunded\""));
    const check = handler.indexOf("BROADBAND_ACCOUNT_NOT_FOUND");
    // The debit now happens inside cashbackEngine.chargeBillPurchase (full price + cashback quote).
    const debit = handler.indexOf("cashbackEngine.chargeBillPurchase");
    expect(check).toBeGreaterThan(-1);
    expect(debit).toBeGreaterThan(-1);
    expect(check).toBeLessThan(debit);
  });

  it("refuses only on not_found, never on an outage", () => {
    const route = ROUTES_CODE.slice(ROUTES_CODE.indexOf("const isBroadband = !!input.provider"));
    const guard = route.slice(route.indexOf("if (isBroadband) {"), route.indexOf("getOrCreateWallet"));
    expect(guard).toContain('check.status === "not_found"');
    expect(guard).not.toContain('check.status === "unavailable"');
    expect(guard).not.toContain('check.status === "unsupported"');
  });

  it("cannot throw its way past the guard into a debit", () => {
    const route = ROUTES_CODE.slice(ROUTES_CODE.indexOf("const isBroadband = !!input.provider"));
    const guard = route.slice(route.indexOf("if (isBroadband) {"), route.indexOf("getOrCreateWallet"));
    expect(guard).toMatch(/\.catch\(/);
    expect(guard).toMatch(/status: "unavailable"/);
  });

  it("tells the customer they were not charged", () => {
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
    expect(screen).toMatch(/identifier="alphanumeric"/);
    expect(bar).toMatch(/\[\^A-Za-z0-9\]/);
  });

  it("keys the lookup on the provider alone, not the chosen bundle", () => {
    expect(screen).toMatch(/productKey=\{provider\}/);
  });

  it("blocks the pay button on not_found and says why on the button itself", () => {
    expect(screen).toContain("accountRejected");
    expect(screen).toMatch(/verifyState === 'not_found'/);
    expect(screen).toMatch(/Check your account number/);
    expect(screen.indexOf("Check your account number")).toBeLessThan(
      screen.indexOf("`Pay ₦${chargeAmount.toLocaleString()}`"),
    );
  });

  it("does not block on an outage", () => {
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
    expect(bar).toContain("token.current !== current");
  });

  it("renders nothing at all when verification is unavailable", () => {
    const found = bar.indexOf("verify-found");
    const notFound = bar.indexOf("verify-not-found");
    expect(found).toBeGreaterThan(-1);
    expect(notFound).toBeGreaterThan(-1);
    expect(bar).not.toContain('testID="verify-unavailable"');
  });

  it("warns that a wrong number cannot be recovered", () => {
    expect(bar).toMatch(/cannot be recovered/);
  });

  it("is wired into both electricity and cable", () => {
    for (const screen of ["electricity.tsx", "cable.tsx"]) {
      const src = stripComments(readFileSync(join(MOBILE, "app", screen), "utf8"));
      expect(src, screen).toContain("<CustomerVerifyBar");
      expect(src, screen).toContain("verifiedName");
      expect(src, screen).toMatch(/label: 'Account name'/);
    }
  });
});
