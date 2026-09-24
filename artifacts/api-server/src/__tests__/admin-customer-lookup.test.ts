import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROUTES = readFileSync(join(__dirname, "../routes/routes.ts"), "utf8");
const TELEMETRY = readFileSync(join(__dirname, "../securityTelemetry.ts"), "utf8");

const HANDLER = (() => {
  const start = ROUTES.indexOf('"/api/admin/customers/by-account"');
  expect(start, "endpoint not registered").toBeGreaterThan(-1);
  const rest = ROUTES.slice(start);
  const end = rest.indexOf("  // Admin: adjust user wallet balance");
  return rest.slice(0, end === -1 ? 4000 : end);
})();

describe("who may call it", () => {
  it("requires an authenticated admin", () => {
    expect(HANDLER).toContain("isAdminMiddleware");
  });

  it("is rate limited", () => {
    expect(HANDLER).toContain("accountLookupLimiter");
  });
});

describe("what it gives back", () => {
  it("returns only a user id", () => {
    expect(HANDLER).toContain("res.json({ userId: row.userId })");
  });

  it("does not select the customer's columns at all", () => {
    expect(HANDLER).toContain("select({ userId: virtualAccounts.userId })");
    expect(HANDLER).not.toContain("maskAdminUser");
    expect(HANDLER).not.toContain("toSafeUser");
  });

  it("distinguishes a malformed number from an unknown one", () => {
    expect(HANDLER).toContain("ACCOUNT_NUMBER_INVALID");
    expect(HANDLER).toContain("ACCOUNT_NOT_FOUND");
    expect(HANDLER).toContain("status(400)");
    expect(HANDLER).toContain("status(404)");
  });
});

describe("the ten-digit rule", () => {
  const accepted = (raw: string): string | null => {
    const digits = raw.replace(/\D/g, "");
    return digits.length !== 10 ? null : digits;
  };

  it("accepts a clean ten-digit number", () => {
    expect(accepted("0123456789")).toBe("0123456789");
  });

  it("accepts one pasted with spaces or dashes", () => {
    expect(accepted("0123 456 789")).toBe("0123456789");
    expect(accepted("0123-456-789")).toBe("0123456789");
  });

  it("REFUSES a prefix, so a half-identified customer cannot be acted on", () => {
    expect(accepted("012345678")).toBeNull();
    expect(accepted("01234")).toBeNull();
    expect(accepted("")).toBeNull();
  });

  it("refuses more than ten digits rather than truncating to a different account", () => {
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
    expect(TELEMETRY).toContain('admin_customer_lookup: "low"');
  });
});
