import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..");
const routes = readFileSync(join(SRC, "routes", "routes.ts"), "utf8");
const localAuth = readFileSync(join(SRC, "localAuth.ts"), "utf8");

const PRE_AUTH_ADMIN_ROUTES = new Set([
  "/api/admin/invites/verify/:token",
  "/api/admin/invites/accept",
  "/api/admin/otp/send",
  "/api/admin/otp/verify",
  "/api/admin/webauthn/login/options",
  "/api/admin/webauthn/login/verify",
  "/api/admin/second-factor",
  "/api/admin/session",
  "/api/admin/force-reset",
]);

const PRE_AUTH_PROTECTIONS = [
  "adminOtpLimiter",
  "adminIpBlockCheck",
  "adminAuthLimiter",
  "resolveAdminCrossOriginAuth",
];

const ADMIN_GUARDS = [
  "isAdminMiddleware",
  "isSuperAdminMiddleware",
  "isFinanceAdminMiddleware",
  "isSupportAdminMiddleware",
  "isExportAdminMiddleware",
];

function adminRouteRegistrations(): Array<{ path: string; middleware: string }> {
  const out: Array<{ path: string; middleware: string }> = [];
  const re = /app\.(get|post|put|patch|delete)\(\s*["'`](\/api\/admin\/[^"'`]*)["'`]/g;
  for (const m of routes.matchAll(re)) {
    const from = m.index! + m[0].length;
    const rest = routes.slice(from, from + 400);
    const handlerAt = rest.search(/async\s*\(|\(\s*req\b|\(\s*_req\b/);
    out.push({ path: m[2], middleware: handlerAt > 0 ? rest.slice(0, handlerAt) : rest });
  }
  return out;
}

const REGISTRATIONS = adminRouteRegistrations();

describe("the admin surface was found", () => {
  it("locates a realistic number of admin routes", () => {
    expect(REGISTRATIONS.length).toBeGreaterThan(30);
  });
});

describe("every admin route is guarded, individually", () => {
  it("names any /api/admin/ route with no admin middleware", () => {
    const unguarded = REGISTRATIONS.filter(
      (r) =>
        !PRE_AUTH_ADMIN_ROUTES.has(r.path) &&
        !ADMIN_GUARDS.some((g) => r.middleware.includes(g)),
    ).map((r) => r.path);

    expect(
      unguarded,
      `these admin routes have no admin middleware between the path and the handler:\n  ` +
        `${unguarded.join("\n  ")}\n` +
        `An /api/admin/ endpoint reachable by a signed-in customer is a privilege escalation. If it ` +
        `is genuinely part of the login flow, add it to PRE_AUTH_ADMIN_ROUTES with its rate limiter.`,
    ).toEqual([]);
  });

  it("carries NO customer isAuthenticated gate — the console authenticates as staff", () => {
    const stillCustomerAuthed = REGISTRATIONS.filter((r) => r.middleware.includes("isAuthenticated")).map(
      (r) => r.path,
    );
    expect(
      stillCustomerAuthed,
      `these admin routes still mount the customer isAuthenticated gate, which blocks staff:\n  ${stillCustomerAuthed.join("\n  ")}`,
    ).toEqual([]);
  });

  it("every pre-auth admin endpoint is rate-limited or IP-checked instead", () => {
    const naked = REGISTRATIONS.filter(
      (r) =>
        PRE_AUTH_ADMIN_ROUTES.has(r.path) &&
        !PRE_AUTH_PROTECTIONS.some((p) => r.middleware.includes(p)),
    ).map((r) => r.path);
    expect(naked, `pre-auth admin endpoints with no limiter or IP check:\n  ${naked.join("\n  ")}`)
      .toEqual([]);
  });

  it("the pre-auth allowlist has not silently grown", () => {
    const declared = REGISTRATIONS.filter((r) => PRE_AUTH_ADMIN_ROUTES.has(r.path));
    expect(declared.length).toBe(PRE_AUTH_ADMIN_ROUTES.size);
  });
});

describe("identity console routes live outside routes.ts and are guarded the same way", () => {
  const identityAdmin = readFileSync(join(SRC, "identity", "identityAdminRoutes.ts"), "utf8");
  const re = /app\.(get|post|put|patch|delete)\(\s*["'`](\/api\/admin\/[^"'`]*)["'`]/g;
  const regs = [...identityAdmin.matchAll(re)].map((m) => {
    const from = m.index! + m[0].length;
    const rest = identityAdmin.slice(from, from + 400);
    const handlerAt = rest.search(/async\s*\(|\(\s*req\b|\(\s*_req\b/);
    return { path: m[2], middleware: handlerAt > 0 ? rest.slice(0, handlerAt) : rest };
  });

  it("finds the identity admin routes", () => {
    expect(regs.length).toBeGreaterThanOrEqual(7);
  });

  it("puts isAdminMiddleware AND an identity permission on every one", () => {
    const bad = regs
      .filter((r) => !r.middleware.includes("isAdminMiddleware") || !/requirePermission\("identity\./.test(r.middleware))
      .map((r) => r.path);
    expect(bad).toEqual([]);
  });

  it("never mounts the customer gate", () => {
    expect(regs.filter((r) => r.middleware.includes("isAuthenticated")).map((r) => r.path)).toEqual([]);
  });

  it("is registered from routes.ts with the staff admin gate", () => {
    expect(routes).toMatch(/registerIdentityAdminRoutes\(app,\s*\{\s*isAdminMiddleware,/);
  });
});

describe("a password reset ends every existing session", () => {
  const transferHold = readFileSync(join(SRC, "transferHold.ts"), "utf8");
  const code = (s: string) =>
    s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const authCode = code(localAuth);

  const resetHandler = (() => {
    const m = authCode.match(/app\.(post|put)\(\s*["'`][^"'`]*\/reset-password["'`]/);
    expect(m, "the /api/auth/reset-password route could not be located").toBeTruthy();
    return authCode.slice(m!.index!, m!.index! + 6000);
  })();

  it("revokes the account's sessions through the one shared path", () => {
    expect(resetHandler).toMatch(/applyTransferHold\(/);
    expect(resetHandler).toMatch(/PASSWORD_CHANGED/);
  });

  it("passes no currentSid, so no session is exempted — not even the caller's", () => {
    const call = resetHandler.slice(resetHandler.indexOf("applyTransferHold("));
    const args = call.slice(0, call.indexOf(");") + 1);
    expect(args).not.toMatch(/currentSid/);
  });

  it("and that path really does delete every session when no sid is exempted", () => {
    const holdCode = code(transferHold);
    expect(holdCode).toMatch(/destroySessions\(userId, opts\.currentSid \?\? null, /);
    expect(holdCode).toMatch(/if \(keepSid\)/);
    expect(holdCode).toMatch(/DELETE FROM sessions WHERE sess->>'userId' = \$\{userId\}`\)/);
    expect(holdCode).toMatch(/db\.delete\(activeSessions\)\.where\(eq\(activeSessions\.userId, userId\)\)/);
  });

  it("clears the brute-force lock too, or the reset leaves the customer locked out", () => {
    const at = resetHandler.indexOf("passwordHash: hashed");
    expect(at, "the reset UPDATE that sets passwordHash could not be located").toBeGreaterThan(-1);
    const updateBlock = resetHandler.slice(at, resetHandler.indexOf("}", at));
    expect(updateBlock).toMatch(/isLoginBlocked: false/);
    expect(updateBlock).toMatch(/loginBlockedUntil: null/);
    expect(updateBlock).toMatch(/passwordAttempts: 0/);
  });
});

describe("the audit suite no longer reads TypeScript at runtime", () => {
  const auditSuite = readFileSync(join(SRC, "audit-suite.ts"), "utf8");

  it("does not read a .ts file, which cannot exist beside the bundle", () => {
    const code = auditSuite
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/readFileSync\([^)]*\.ts["'`]/);
    expect(code).not.toMatch(/new URL\(["'`]\.\/[A-Za-z-]+\.ts["'`]/);
  });

});
