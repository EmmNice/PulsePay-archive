import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..");
const raw = (p: string) => readFileSync(join(SRC, p), "utf8");
const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const routes = raw(join("routes", "routes.ts"));
const routesCode = stripComments(routes);
const localAuth = raw("localAuth.ts");
const localAuthCode = stripComments(localAuth);

function handlerSlice(source: string, verb: string, path: string, span = 2500): string {
  const re = new RegExp(`app\\.${verb}\\(\\s*["'\`]${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'\`]`);
  const m = source.match(re);
  expect(m, `route ${verb.toUpperCase()} ${path} not found`).toBeTruthy();
  return source.slice(m!.index!, m!.index! + span);
}

function middlewareSpan(source: string, verb: string, path: string): string {
  const slice = handlerSlice(source, verb, path, 500);
  const handlerAt = slice.search(/async\s*\(|\(\s*req\b|\(\s*_req\b/);
  return handlerAt > 0 ? slice.slice(0, handlerAt) : slice;
}

describe("1. admin transaction-status change closes the terminal-state TOCTOU", () => {
  const handler = handlerSlice(routesCode, "patch", "/api/admin/transactions/:txId/status", 2000);

  it("makes the terminal check part of the UPDATE, not a separate read", () => {
    expect(handler).toMatch(/\.update\(transactions\)/);
    expect(handler).toMatch(/eq\(transactions\.status,\s*["']pending["']\)/);
  });

  it("still runs behind the finance-admin + mutable-tx guards", () => {
    const mw = middlewareSpan(routes, "patch", "/api/admin/transactions/:txId/status");
    expect(mw).toMatch(/isAdminMiddleware/);
    expect(mw).toMatch(/isFinanceAdminMiddleware/);
    expect(mw).toMatch(/requireMutableTx\(\)/);
  });

  it("returns 409 TERMINAL_STATE (not a misleading 404) when the row was already terminal", () => {
    expect(handler).toMatch(/code:\s*["']TERMINAL_STATE["']/);
    expect(handler).toMatch(/currentStatus/);
    expect(handler).toMatch(/terminal_state_violation/);
  });
});

describe("2. admin 2FA OTP is hashed at rest and compared in constant time", () => {
  it("hashes the code before storing it in memory and the DB", () => {
    expect(routesCode).toMatch(/bcrypt\.hash\(code,\s*10\)/);
    expect(routesCode).toMatch(/adminOtpStore\.set\(userId,\s*\{\s*code:\s*codeHash/);
    expect(routesCode).toMatch(/adminOtpCode:\s*codeHash/);
  });

  it("verifies with bcrypt.compare, not a plaintext string comparison", () => {
    expect(routesCode).toMatch(/bcrypt\.compare\(String\(code\)\.trim\(\),\s*stored\.code\)/);
    expect(routesCode).not.toMatch(/stored\.code\s*!==\s*code/);
  });

  it("never persists the plaintext code to the users table", () => {
    expect(routesCode).not.toMatch(/adminOtpCode:\s*code\b/);
  });
});

describe("3. reset-password enforces the same strength as signup", () => {
  const handler = (() => {
    const m = localAuthCode.match(/app\.(post|put)\(\s*["'`][^"'`]*\/reset-password["'`]/);
    expect(m, "reset-password route not found").toBeTruthy();
    return localAuthCode.slice(m!.index!, m!.index! + 1200);
  })();

  it("requires a letter and a number, not just length", () => {
    expect(handler).toMatch(/newPassword\.length\s*<\s*8/);
    expect(handler).toMatch(/\/\[a-zA-Z\]\/\.test\(newPassword\)/);
    expect(handler).toMatch(/\/\[0-9\]\/\.test\(newPassword\)/);
  });
});

describe("4. raising a customer's KYC tier requires the compliance tier", () => {
  it("PATCH /api/admin/users/:userId/kyc is behind isComplianceAdminMiddleware", () => {
    const mw = middlewareSpan(routes, "patch", "/api/admin/users/:userId/kyc");
    expect(mw).toMatch(/isComplianceAdminMiddleware/);
  });

  it("POST /api/admin/kyc/review is behind isComplianceAdminMiddleware", () => {
    const mw = middlewareSpan(routes, "post", "/api/admin/kyc/review");
    expect(mw).toMatch(/isComplianceAdminMiddleware/);
  });
});

describe("5. the password-reset link is never logged in production", () => {
  const handler = (() => {
    const m = localAuthCode.match(/app\.post\(\s*["'`][^"'`]*\/forgot-password["'`]/);
    expect(m, "forgot-password route not found").toBeTruthy();
    return localAuthCode.slice(m!.index!, m!.index! + 4000);
  })();

  it("logs the dev link only after the production guard returns", () => {
    const prodGuardAt = handler.search(/if\s*\(isProduction\)/);
    const logAt = handler.search(/console\.log\(`\[DEV\] Password reset link/);
    expect(prodGuardAt, "isProduction guard not found in forgot-password").toBeGreaterThan(-1);
    expect(logAt, "dev reset-link log not found").toBeGreaterThan(-1);
    expect(logAt).toBeGreaterThan(prodGuardAt);
  });
});

describe("6. resend-otp is throttled as an OTP-send path", () => {
  it("carries otpLimiter in addition to authLimiter", () => {
    const mw = middlewareSpan(localAuth, "post", "/api/auth/resend-otp");
    expect(mw).toMatch(/authLimiter/);
    expect(mw).toMatch(/otpLimiter/);
  });
});

describe("7. admin banner update does not leak raw error detail on a 500", () => {
  const handler = handlerSlice(routesCode, "patch", "/api/admin/banners/:id", 3000);

  it("routes unexpected failures through internalError, not res.json({ message: e.message })", () => {
    expect(handler).toMatch(/internalError\(res,\s*e,\s*["']Failed to update banner["']\)/);
    expect(handler).not.toMatch(/status\(e\.message === ["']Banner not found["'] \? 404 : 500\)/);
  });
});

describe("8. a password-reset token is consumed atomically, so it is genuinely single-use", () => {
  const handler = (() => {
    const m = localAuthCode.match(/app\.(post|put)\(\s*["'`][^"'`]*\/reset-password["'`]/);
    expect(m, "reset-password route not found").toBeTruthy();
    return localAuthCode.slice(m!.index!, m!.index! + 3000);
  })();

  it("claims the token with an UPDATE ... RETURNING rather than a SELECT", () => {
    const claimAt = handler.indexOf("db.update(passwordResetTokens)");
    expect(claimAt, "the claiming UPDATE was not found").toBeGreaterThan(-1);

    const claim = handler.slice(claimAt, claimAt + 700);
    expect(claim).toMatch(/set\(\{ used: true \}\)/);
    expect(claim).toMatch(/eq\(passwordResetTokens\.used, false\)/);
    expect(claim).toMatch(/gt\(passwordResetTokens\.expiresAt, new Date\(\)\)/);
    expect(claim).toMatch(/\.returning\(/);
  });

  it("does not read the token with a SELECT before consuming it", () => {
    expect(handler).not.toMatch(/db\.select\(\)\.from\(passwordResetTokens\)/);
  });

  it("no longer marks the token used a second time, after the password write", () => {
    expect(handler).not.toMatch(/passwordResetTokens\.id, record\.id/);
  });

  it("answers every failure — forged, expired, already used — with one message", () => {
    expect(handler).toMatch(/This reset link is invalid or has expired/);
    expect(handler).not.toMatch(/already been used/i);
  });

  it("hashes the supplied token as a string, so a non-string body cannot 500", () => {
    expect(handler).toMatch(/createHash\("sha256"\)\.update\(String\(token\)\)/);
  });
});
