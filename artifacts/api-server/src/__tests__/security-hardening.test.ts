import fs from "fs";
import path from "path";

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

const ORIGINAL_ENV = { ...process.env };
afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

let lockoutState: any = { locked: false };
let pinHash: string | null = "$2a$10$fakehashfakehashfakehashfa";
let forcesPinReset = false;
let verifyResult: any = { valid: true, locked: false };

vi.mock("../pin.js", () => ({
  checkLockout: async () => lockoutState,
  verifyTransferPin: async () => verifyResult,
  setTransferPin: async () => undefined,
}));

vi.mock("../db.js", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async () => [{ transferPinHash: pinHash, forcesPinReset }],
      }),
    }),
  },
}));

vi.mock("../email.js", () => ({
  sendEmail: async () => ({ ok: true }),
  accountLockedEmailHtml: () => "<p>locked</p>",
}));

const { checkPinForDebit, PIN_GATE_CODES } = await import("../pinGate.js");

describe("transaction PIN gate — the only door money leaves through", () => {
  beforeEach(() => {
    lockoutState = { locked: false };
    pinHash = "$2a$10$fakehashfakehashfakehashfa";
    forcesPinReset = false;
    verifyResult = { valid: true, locked: false };
  });

  it("REFUSES a debit when the account has no PIN configured", async () => {
    pinHash = null;
    const outcome = await checkPinForDebit("user-1", undefined);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(403);
    expect(outcome.body.code).toBe(PIN_GATE_CODES.setupRequired);
  });

  it("refuses a debit while a PIN reset is required, even if the old hash remains", async () => {
    forcesPinReset = true;
    const outcome = await checkPinForDebit("user-1", "1234", { biometricAuthorized: true });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(403);
    expect(outcome.body.code).toBe(PIN_GATE_CODES.setupRequired);
  });

  it("refuses a debit when a PIN exists but none was supplied", async () => {
    const outcome = await checkPinForDebit("user-1", undefined);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.body.code).toBe(PIN_GATE_CODES.required);
  });

  it("allows the debit when the PIN is correct", async () => {
    const outcome = await checkPinForDebit("user-1", "1234");
    expect(outcome.ok).toBe(true);
  });

  it("rejects a wrong PIN as WRONG_PIN, not as ACCOUNT_LOCKED", async () => {
    verifyResult = { valid: false, locked: false, attemptsLeft: 2 };
    const outcome = await checkPinForDebit("user-1", "9999");
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(401);
    expect(outcome.body.code).toBe(PIN_GATE_CODES.wrong);
    expect(outcome.body.attemptsLeft).toBe(2);
  });

  it("checks lockout BEFORE the PIN, so probing cannot extend a lock", async () => {
    lockoutState = { locked: true, lockedUntil: new Date(Date.now() + 3600_000) };
    let verifyCalled = false;
    verifyResult = { valid: false, locked: false };
    const spy = { get called() { return verifyCalled; } };
    const outcome = await checkPinForDebit("user-1", "1234");
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.body.code).toBe(PIN_GATE_CODES.locked);
    expect(spy.called).toBe(false);
  });

  it("reports a lock caused by this attempt as ACCOUNT_LOCKED", async () => {
    verifyResult = { valid: false, locked: true, lockedUntil: new Date(Date.now() + 86_400_000) };
    const outcome = await checkPinForDebit("user-1", "0000");
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(403);
    expect(outcome.body.code).toBe(PIN_GATE_CODES.locked);
  });
});

describe("every money-out endpoint is behind the PIN gate", () => {
  const routes = (read("routes/routes.ts") + "\n" + read("transfers/externalCore.ts"));

  it("routes the bill endpoints through requirePinForDebit", () => {
    const billRoutes =
      routes.match(
        /requireNoLockout, financialLimiter, (?:requireRecentActivity, )?requirePinForDebit\(getUserId\)/g,
      ) ?? [];
    expect(billRoutes.length).toBe(5);
  });

  it("gates the subscription route specifically, since it also creates a standing mandate", () => {
    const line = routes.split("\n").find((l) => l.includes("api.subscriptions.create.path"));
    expect(line).toBeTruthy();
    expect(line).toContain("requirePinForDebit(getUserId)");
    expect(line).toContain("requireRecentActivity");
  });

  it("routes card funding through requirePinForDebit", () => {
    const fundLine = routes.split("\n").find((l) => l.includes('app.post("/api/cards/:cardId/fund"'));
    expect(fundLine).toBeTruthy();
    expect(fundLine).toContain('requirePinForDebit(getUserId, "card_fund")');
  });

  it("rate-limits every route that spends transfer-PIN attempts", () => {
    expect(routes).not.toMatch(/requirePinForDebit\(getUserId(?:, "\w+")?\), financialLimiter/);

    for (const line of routes.split("\n")) {
      if (!line.includes("app.")) continue;
      const gateAt = line.search(/requirePinForDebit\(getUserId/);
      const spendsAttempts = gateAt > -1 || line.includes('app.post("/api/cards/:cardId/pin/set"');
      if (!spendsAttempts) continue;
      expect(line, line.trim().slice(0, 120)).toContain("financialLimiter");
      const limiterAt = line.indexOf("financialLimiter");
      if (gateAt > -1) expect(limiterAt).toBeLessThan(gateAt);
    }
  });

  it("uses the shared gate on both transfer routes rather than inlining it again", () => {
    expect(routes).toMatch(/checkPinForDebit\(userId, req\.body\?\.pin,?/);
    expect(routes).toMatch(/checkPinForDebit\(senderId, req\.body\?\.pin,?/);
    const biometricCalls = routes.match(/biometricAuthorized:\s*\w+\([^()]*\)/g) ?? [];
    expect(biometricCalls.length).toBeGreaterThan(0);
    for (const call of biometricCalls) {
      expect(call.replace(/^biometricAuthorized:\s*/, "")).toMatch(
        /^consumeBiometricAuthorization\(req, "\w+"\)$/,
      );
    }
    expect(routes).not.toMatch(/!pinResult\w*\.valid && !pinResult\w*\.noPinSet/);
    expect(routes).toContain("checkPinForDebit(userId, transferPin)");
  });

  it("has no unbraced `if` guarding a PIN result", () => {
    expect(routes).not.toMatch(/if \(pinResult\w*\.locked\)\s*\/\//);
  });
});

describe("session signing key", () => {
  it("refuses to start in production without SESSION_SECRET", async () => {
    const { resolveSessionSecret } = await import("../integrations/auth/oidcAuth.js");
    process.env.NODE_ENV = "production";
    delete process.env.SESSION_SECRET;
    expect(() => resolveSessionSecret()).toThrow(/SESSION_SECRET/);
  });

  it("refuses a secret too short to be worth having", async () => {
    const { resolveSessionSecret } = await import("../integrations/auth/oidcAuth.js");
    process.env.NODE_ENV = "production";
    process.env.SESSION_SECRET = "tooshort";
    expect(() => resolveSessionSecret()).toThrow(/at least/);
  });

  it("accepts a strong configured secret", async () => {
    const { resolveSessionSecret } = await import("../integrations/auth/oidcAuth.js");
    process.env.NODE_ENV = "production";
    process.env.SESSION_SECRET = "x".repeat(48);
    expect(resolveSessionSecret()).toBe("x".repeat(48));
  });

  it("generates a random per-process key in development instead of a known literal", async () => {
    const { resolveSessionSecret } = await import("../integrations/auth/oidcAuth.js");
    process.env.NODE_ENV = "development";
    delete process.env.SESSION_SECRET;
    const a = resolveSessionSecret();
    const b = resolveSessionSecret();
    expect(a).not.toBe("pulsepay-dev-secret-change-in-prod");
    expect(a.length).toBeGreaterThanOrEqual(32);
    // Stable within the process: bearerSessionShim re-resolves the key on every request, and
    // a different key per call meant its injected cookie never verified.
    expect(a).toBe(b);
  });

  it("has no fallback secret literal left in the source", () => {
    const src = read("integrations/auth/oidcAuth.ts");
    expect(src).not.toMatch(/SESSION_SECRET\s*\?\?\s*["'][^"']+["']/);
  });
});

describe("break-glass super-admin", () => {
  it("grants nothing when ADMIN_USER_ID is unset", async () => {
    const { isBootstrapSuperAdmin, bootstrapSuperAdminId } = await import("../superAdmin.js");
    delete process.env.ADMIN_USER_ID;
    expect(bootstrapSuperAdminId()).toBeNull();
    expect(isBootstrapSuperAdmin("61070832")).toBe(false);
    expect(isBootstrapSuperAdmin("52560845")).toBe(false);
    expect(isBootstrapSuperAdmin(undefined)).toBe(false);
    expect(isBootstrapSuperAdmin(null)).toBe(false);
    expect(isBootstrapSuperAdmin("")).toBe(false);
  });

  it("grants only the explicitly configured id", async () => {
    const { isBootstrapSuperAdmin } = await import("../superAdmin.js");
    process.env.ADMIN_USER_ID = "chosen-operator-id";
    expect(isBootstrapSuperAdmin("chosen-operator-id")).toBe(true);
    expect(isBootstrapSuperAdmin("someone-else")).toBe(false);
  });

  it("has no hardcoded super-admin id anywhere in the source", () => {
    for (const rel of ["routes/routes.ts", "integrations/auth/storage.ts", "audit-suite.ts"]) {
      expect(read(rel), `${rel} still contains a hardcoded super-admin id`).not.toMatch(
        /ADMIN_USER_ID\s*(\?\?|\|\|)\s*["']\d+["']/,
      );
    }
  });

  it("grants privilege only from an explicitly configured ADMIN_EMAIL", () => {
    const src = read("localAuth.ts");
    expect(src).toContain('const configuredAdminEmail = (process.env.ADMIN_EMAIL ?? "").trim().toLowerCase();');
    expect(src).toContain("configuredAdminEmail &&");
    expect(src).toContain('logSecurityEvent("admin_privilege_bootstrapped"');
    expect(read("audit-suite.ts")).toContain('const ADMIN_EMAIL = (process.env.ADMIN_EMAIL ?? "").trim().toLowerCase();');
  });

  it("counts failed password attempts for admins too", () => {
    expect(read("localAuth.ts")).not.toContain("const isAdminUser = user.isAdmin || user.isSuperAdmin;");
  });
});

describe("admin endpoints are authenticated", () => {
  const routes = (read("routes/routes.ts") + "\n" + read("transfers/externalCore.ts"));

  it("GET /api/admin/session no longer accepts an identity from the query string", () => {
    const line = routes.split("\n").find((l) => l.includes('app.get("/api/admin/session"'));
    expect(line).toBeTruthy();
    expect(line).toContain("adminAuthLimiter");
    expect(routes).not.toContain("req.query?.userId as string | undefined");
  });
});

describe("user identifiers", () => {
  it("are minted from a CSPRNG, not Math.random", () => {
    const src = read("localAuth.ts");
    expect(src).not.toMatch(/return Math\.random\(\)\.toString\(36\)/);
    expect(src).toMatch(/function generateId\(\)\s*\{\s*return crypto\.randomUUID\(\);/);
  });
});

describe("external transfer money integrity", () => {
  const routes = (read("routes/routes.ts") + "\n" + read("transfers/externalCore.ts"));

  it("treats a CONFIRMED provider failure as failed, not pending", () => {
    expect(routes).not.toContain('settled = result.status === "SUCCESS" ? "completed" : "pending";\n            await storage.updateBankTransferStatus');
    expect(routes).toContain('if (result.status === "FAILED")');
    expect(routes).toMatch(/rejected the payout at dispatch with a confirmed FAILED response/);
    expect(routes).toMatch(/no money left PulsePay\. Returned automatically/);
  });

  it("never fabricates a completed payout in production", () => {
    expect(routes).toContain("} else if (!isProductionEnv) {");
    expect(routes).toMatch(/No transfer provider is configured, so the payout was never attempted/);
  });

  it("returns the money on every branch of the transfer route that knows nothing was sent", () => {
    const start = routes.indexOf('app.post("/api/transfers/external"');
    expect(start, "the external transfer route was not found").toBeGreaterThan(-1);
    const route =
      routes.slice(start, routes.indexOf("\n  app.", start + 100)) +
      require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "transfers", "externalCore.ts"), "utf8");

    const calls = route.match(/autoReverseFailedTransfer\(/g) ?? [];
    expect(calls.length, "expected all four provable-failure branches to return the money").toBe(4);

    expect(route).not.toContain("storage.flagTransferForRefund(");
  });

  it("has an else-branch for a missing payout account, so the debit cannot go unremarked", () => {
    const idx = routes.indexOf("const sourceAccount: string | undefined = va?.accountNumber;");
    expect(idx).toBeGreaterThan(-1);
    const region = routes.slice(idx, idx + 12000);
    expect(region).toMatch(/if \(sourceAccount\) \{/);
    expect(region, "the no-source-account case must be handled, not fallen through").toContain(
      "No provisioned payout account at dispatch",
    );
    expect(region).toContain("autoReverseFailedTransfer");
  });

  it("refuses before debiting when no payout source exists", () => {
    expect(routes).toContain("PAYOUT_ACCOUNT_NOT_PROVISIONED");
    const gateIdx = routes.indexOf("PAYOUT_ACCOUNT_NOT_PROVISIONED");
    const debitIdx = routes.indexOf("Insufficient balance. You need ₦");
    expect(gateIdx).toBeGreaterThan(0);
    expect(gateIdx).toBeLessThan(debitIdx);
  });
});
