/**
 * Resolving an account number to a customer, for the admin controls desk.
 *
 * The endpoint is a dozen lines, and every one of them is a decision about disclosure or
 * about acting on the wrong person. Asserted from the source because the handler is inline
 * in routes.ts; where the logic is separable (the ten-digit rule) it is executed.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROUTES = readFileSync(join(__dirname, "../routes/routes.ts"), "utf8");
const TELEMETRY = readFileSync(join(__dirname, "../securityTelemetry.ts"), "utf8");

/** Just this handler, so an assertion cannot be satisfied by some other route. */
const HANDLER = (() => {
  const start = ROUTES.indexOf('"/api/admin/customers/by-account"');
  expect(start, "endpoint not registered").toBeGreaterThan(-1);
  // Ends where the next route registration begins.
  const rest = ROUTES.slice(start);
  const end = rest.indexOf("  // Admin: adjust user wallet balance");
  return rest.slice(0, end === -1 ? 4000 : end);
})();

describe("who may call it", () => {
  it("requires an authenticated admin", () => {
    expect(HANDLER).toContain("isAuthenticated");
    expect(HANDLER).toContain("isAdminMiddleware");
  });

  it("is rate limited", () => {
    /*
     * An admin can already list every customer, so this leaks nothing new. The limiter is
     * there because making account-number entry the primary interaction turns a typo into a
     * probe — and without it, "somebody is enumerating account numbers with a stolen admin
     * session" looks exactly like an agent having a busy afternoon.
     */
    expect(HANDLER).toContain("accountLookupLimiter");
  });
});

describe("what it gives back", () => {
  it("returns only a user id", () => {
    /*
     * The narrowest possible response, on purpose. `/api/admin/users/:id/details` already
     * returns the customer through toSafeUser then maskAdminUser and is the shape the console
     * renders everywhere else. A second endpoint returning its own copy of a customer would
     * be a second place for the masking rules to be wrong, and the laxer copy always wins.
     */
    expect(HANDLER).toContain("res.json({ userId: row.userId })");
  });

  it("does not select the customer's columns at all", () => {
    // Not even to filter them afterwards — what is never read cannot be leaked by a later
    // edit that adds a field to the response.
    expect(HANDLER).toContain("select({ userId: virtualAccounts.userId })");
    expect(HANDLER).not.toContain("maskAdminUser");
    expect(HANDLER).not.toContain("toSafeUser");
  });

  it("distinguishes a malformed number from an unknown one", () => {
    // "Enter ten digits" and "no such customer" need different answers, or an agent retypes a
    // number that was never wrong.
    expect(HANDLER).toContain("ACCOUNT_NUMBER_INVALID");
    expect(HANDLER).toContain("ACCOUNT_NOT_FOUND");
    expect(HANDLER).toContain("status(400)");
    expect(HANDLER).toContain("status(404)");
  });
});

describe("the ten-digit rule", () => {
  /** The normalisation the handler performs, extracted so the boundary can be executed. */
  const accepted = (raw: string): string | null => {
    const digits = raw.replace(/\D/g, "");
    return digits.length !== 10 ? null : digits;
  };

  it("accepts a clean ten-digit number", () => {
    expect(accepted("0123456789")).toBe("0123456789");
  });

  it("accepts one pasted with spaces or dashes", () => {
    // An agent retyping a number they already have on screen is how the wrong one gets typed.
    expect(accepted("0123 456 789")).toBe("0123456789");
    expect(accepted("0123-456-789")).toBe("0123456789");
  });

  it("REFUSES a prefix, so a half-identified customer cannot be acted on", () => {
    /*
     * The assertion that matters most. A partial match would let an agent open — and then
     * restrict, debit or suspend — a customer they only half-identified. Exact length only.
     */
    expect(accepted("012345678")).toBeNull();
    expect(accepted("01234")).toBeNull();
    expect(accepted("")).toBeNull();
  });

  it("refuses more than ten digits rather than truncating to a different account", () => {
    // Truncating "01234567891" to "0123456789" would silently resolve a DIFFERENT customer.
    expect(accepted("01234567891")).toBeNull();
  });

  it("refuses a string with no digits in it", () => {
    expect(accepted("not a number")).toBeNull();
  });

  it("enforces the length in the handler, not only in the UI", () => {
    expect(HANDLER).toContain("digits.length !== 10");
    expect(HANDLER).toContain('replace(/\\D/g, "")');
  });
});

describe("the lookup is recorded", () => {
  it("logs a security event", () => {
    expect(HANDLER).toContain("logSecurityEvent(");
    expect(HANDLER).toContain("admin_customer_lookup");
  });

  it("the event type is registered, or logging it is a type error at best and a silent drop at worst", () => {
    expect(TELEMETRY).toContain('| "admin_customer_lookup"');
    expect(TELEMETRY).toMatch(/admin_customer_lookup: "(low|medium|high|critical)"/);
  });

  it("is low severity, because a lookup is the ordinary start of a support call", () => {
    // Anything higher would bury the events that matter. The value here is the rate.
    expect(TELEMETRY).toContain('admin_customer_lookup: "low"');
  });
});
