/**
 * Every admin route is behind an admin guard, and a password reset ends every session.
 *
 * ## Why these moved out of the runtime audit suite
 *
 * Both properties were being checked by `audit-suite.ts`, at runtime, in production, by reading
 * TypeScript source off disk:
 *
 *     readFileSync(new URL("./localAuth.ts", import.meta.url).pathname, "utf-8")
 *     readFileSync(new URL("./routes.ts",    import.meta.url).pathname, "utf-8")
 *
 * The server is bundled to `dist/` by esbuild before it is deployed, so `import.meta.url` resolves
 * inside `dist/` and there is no `.ts` file next to it. Both checks therefore failed on every run
 * with `ENOENT: no such file or directory, open '/app/artifacts/api-server/dist/localAuth.ts'`, and
 * were reported at HIGH severity in the owner's console.
 *
 * That is worse than having no check. Two of twenty-four checks were permanently red, which trains
 * whoever reads that page to discount red — and neither of them ever evaluated the property it
 * named. The console said "spot-check isAdmin middleware present" and what it actually established
 * was that a file was missing.
 *
 * Source text is a build-time fact, so it belongs in a build-time gate. Here the source really is
 * on disk, and `pnpm verify` is the only CI this project has.
 *
 * ## The second bug, in the check's own logic
 *
 * The admin-route check compared two whole-file counts:
 *
 *     passed = (references to any admin middleware) >= (number of /api/admin/ routes)
 *
 * Those are unrelated totals. A single route listing three guards, or a comment mentioning
 * `isAdminMiddleware`, offsets a route with none — so an unguarded admin endpoint could pass. The
 * test below instead checks **each route individually**, which is what the name always claimed.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..");
const routes = readFileSync(join(SRC, "routes", "routes.ts"), "utf8");
const localAuth = readFileSync(join(SRC, "localAuth.ts"), "utf8");

/**
 * Admin endpoints that are reachable WITHOUT admin auth, because they are how you become an admin.
 *
 * Every one is part of the login or recovery flow — verifying an invite, the OTP exchange, the
 * passkey challenge, the second factor, reading the session, forcing a reset. Requiring
 * `isAdminMiddleware` on these would make admin login impossible.
 *
 * The list is explicit rather than pattern-matched so that ADDING an unauthenticated admin
 * endpoint fails this test until somebody writes it down here. That is the point: the danger is
 * not these nine, it is the tenth one added by accident.
 */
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

/** Protections that must stand in for admin auth on a pre-auth endpoint. */
const PRE_AUTH_PROTECTIONS = [
  "adminOtpLimiter",
  "adminIpBlockCheck",
  "adminAuthLimiter",
  "resolveAdminCrossOriginAuth",
];

/** The guards that make a route admin-only. */
const ADMIN_GUARDS = [
  "isAdminMiddleware",
  "isSuperAdminMiddleware",
  "isFinanceAdminMiddleware",
  "isSupportAdminMiddleware",
];

/**
 * Every `app.<verb>("/api/admin/…", …)` registration, with the arguments that precede its handler.
 *
 * The slice runs from the path literal to the start of the handler — `async (`, `(req`, or an
 * arrow — because that span is exactly where middleware is listed. Taking the whole call would
 * sweep in the handler body, and a body that merely mentions a guard's name would count as guarded.
 */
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
    /*
     * Otherwise a regex that silently stops matching turns this whole file green. The count is a
     * floor, not an assertion about the exact number, so adding routes does not fail it.
     */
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
    /*
     * The cutover to the standalone staff identity removed the customer `isAuthenticated` gate from
     * every admin route: `isAdminMiddleware` now authenticates a STAFF session (via the bridge), and
     * a staff-only account has no customer `req.session.userId` at all. Leaving `isAuthenticated` in
     * front would REJECT staff before the staff gate ran. So the invariant flipped: an admin route
     * carrying the customer gate is now the bug.
     */
    const stillCustomerAuthed = REGISTRATIONS.filter((r) => r.middleware.includes("isAuthenticated")).map(
      (r) => r.path,
    );
    expect(
      stillCustomerAuthed,
      `these admin routes still mount the customer isAuthenticated gate, which blocks staff:\n  ${stillCustomerAuthed.join("\n  ")}`,
    ).toEqual([]);
  });

  it("every pre-auth admin endpoint is rate-limited or IP-checked instead", () => {
    /*
     * These are the nine endpoints an unauthenticated caller can reach on the admin surface. They
     * cannot have admin auth, so a limiter is the only thing standing between them and unlimited
     * guessing at the highest-privilege credential in the system.
     */
    const naked = REGISTRATIONS.filter(
      (r) =>
        PRE_AUTH_ADMIN_ROUTES.has(r.path) &&
        !PRE_AUTH_PROTECTIONS.some((p) => r.middleware.includes(p)),
    ).map((r) => r.path);
    expect(naked, `pre-auth admin endpoints with no limiter or IP check:\n  ${naked.join("\n  ")}`)
      .toEqual([]);
  });

  it("the pre-auth allowlist has not silently grown", () => {
    // A declared exemption is fine; an undeclared one is the bug. This pins the count so the
    // allowlist itself cannot drift without somebody noticing.
    const declared = REGISTRATIONS.filter((r) => PRE_AUTH_ADMIN_ROUTES.has(r.path));
    expect(declared.length).toBe(PRE_AUTH_ADMIN_ROUTES.size);
  });
});

describe("a password reset ends every existing session", () => {
  /*
   * The property the ENOENT check was meant to establish. If a reset leaves sessions alive then a
   * customer who resets BECAUSE they think someone else is in their account has not removed them —
   * which is the one thing a reset is for.
   *
   * ## The old check would have cried wolf even if it could read the file
   *
   * It looked for `DELETE FROM sessions` or `delete(activeSessions)` inside `localAuth.ts`. The
   * revocation was refactored into `applyTransferHold` in `transferHold.ts`, so those strings are
   * no longer in `localAuth.ts` at all — and the check would have reported
   * "password-reset handler does NOT appear to delete sessions" on a system where every session IS
   * destroyed. A false alarm about a hole that is not there is worse than ENOENT: it sends somebody
   * chasing a bug that does not exist.
   *
   * So the property is verified where it actually lives, across both files.
   */
  const transferHold = readFileSync(join(SRC, "transferHold.ts"), "utf8");
  const code = (s: string) =>
    s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const authCode = code(localAuth);

  /** The reset-password ROUTE, not the reset LINK — the file contains both. */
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
    /*
     * This is the security-critical detail. `applyTransferHold` keeps the current session alive
     * when given a `currentSid`. A reset reached through an emailed link is a RECOVERY flow, so if
     * the request came from an attacker holding a stolen session, exempting "the current session"
     * would preserve exactly the access the reset is meant to destroy.
     */
    const call = resetHandler.slice(resetHandler.indexOf("applyTransferHold("));
    const args = call.slice(0, call.indexOf(");") + 1);
    expect(args).not.toMatch(/currentSid/);
  });

  it("and that path really does delete every session when no sid is exempted", () => {
    /*
     * Verifying the delegation is worthless if the delegate does not do it.
     *
     * The deletion moved again — out of an inline branch in `applyTransferHold` and into a
     * private `destroySessions(userId, keepSid)`, so that the administrative suspension path
     * could revoke sessions WITHOUT also applying a twelve-hour transfer hold. So this now
     * checks two links instead of one: that `applyTransferHold` forwards the caller's
     * exemption (or its absence) to the single destroyer, and that the destroyer branches on
     * it and deletes everything when nothing is exempted. Pinning the hand-off as well as the
     * SQL is what stops a future refactor from quietly dropping `currentSid` on the floor and
     * exempting nothing — or, worse, exempting everything.
     */
    const holdCode = code(transferHold);
    expect(holdCode).toMatch(/destroySessions\(userId, opts\.currentSid \?\? null\)/);
    expect(holdCode).toMatch(/if \(keepSid\)/);
    expect(holdCode).toMatch(/DELETE FROM sessions WHERE sess->>'userId' = \$\{userId\}`\)/);
    expect(holdCode).toMatch(/db\.delete\(activeSessions\)\.where\(eq\(activeSessions\.userId, userId\)\)/);
  });

  it("clears the brute-force lock too, or the reset leaves the customer locked out", () => {
    /*
     * Recorded in localAuth's own comment: the reset used to set only `passwordHash`, so a customer
     * locked out by failed attempts completed the whole flow, was told to log in, and got 403
     * LOGIN_BLOCKED. Proving control of the inbox is stronger evidence than knowing the password.
     *
     * Scoped to the UPDATE that actually sets the new password, not to a window of the handler.
     * `isLoginBlocked: false` appears at four sites in this file, and an earlier version of this
     * assertion searched 6000 characters from the route — so deleting the lock-clearing from THIS
     * update still matched a different one further down and the test stayed green. Found by an
     * injected negative control.
     */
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
    /*
     * The regression guard. Re-adding a source read would restore two permanent HIGH findings that
     * verify nothing, and it would look like added coverage.
     *
     * Comments are stripped first. The explanation left in `audit-suite.ts` QUOTES the very call it
     * is warning against, so a raw scan flags the documentation as the offence — which is how an
     * earlier version of this assertion failed on correct code.
     */
    const code = auditSuite
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/readFileSync\([^)]*\.ts["'`]/);
    expect(code).not.toMatch(/new URL\(["'`]\.\/[A-Za-z-]+\.ts["'`]/);
  });

  it("says where the two checks went", () => {
    // So the next person to notice the count dropped from 24 finds the reason in the file.
    expect(auditSuite).toMatch(/adminRouteGuards\.test\.ts/);
  });
});
