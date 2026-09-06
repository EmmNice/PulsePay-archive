/**
 * The admin panel and the customer app must not be one surface.
 *
 * ## What they were
 *
 * One Express app, one session cookie (`connect.sid`, path `/`) carrying both
 * `userId` and the admin two-factor flags, one React bundle, one `index.html`, one
 * login endpoint, one origin allowlist. The only separation was client-side route
 * guards plus per-route admin middleware.
 *
 * Consequences, all of them real:
 *
 *   - **Admin capability travelled with every consumer request.** Anything able to
 *     read or replay the session cookie on any of ~300 consumer endpoints held the
 *     admin console too.
 *   - **Super-admins skipped the second factor entirely.** `isAdminMiddleware`
 *     returned `next()` for them above the OTP check, so a super-admin signing in at
 *     the ordinary CUSTOMER login form had full `/api/admin/*` access without ever
 *     opening the console.
 *   - **The admin bearer token was attached to every request**, admin or not, by
 *     `queryClient.ts`.
 *   - **An authenticated non-admin was told the route was an admin route** —
 *     `403 {"message":"Admin access required."}`.
 *   - **An anonymous visitor could be redirected to the admin login** purely because
 *     of the hostname the bundle was served from, and the check matched *any*
 *     `*.vercel.app`.
 *   - **`adminPortalKeyGuard` was never mounted**, so the `X-Admin-Key` the client
 *     shipped from a public bundle was checked by nothing while readiness counted it
 *     as configured.
 *
 * These tests drive the real cookie helpers and the real middleware wiring.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect, beforeEach, afterEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.SESSION_SECRET ??= "a-test-session-secret-of-adequate-length";

const {
  ADMIN_SESSION_COOKIE,
  ADMIN_SESSION_PATH,
  ADMIN_SESSION_TTL_MS,
  ADMIN_IDLE_TIMEOUT_MS,
  mintAdminSession,
  readAdminSession,
  adminIpBindingMode,
  readAdminSessionForRequest,
  bindingOf,
  adminSessionCookieValue,
} = await import("../admin-session.js");

const { legacySessionCookieShim, adminHostGuard, isAdminPath, configuredAdminHost } = await import(
  "../admin-isolation.js"
);
const { USER_SESSION_COOKIE, LEGACY_SESSION_COOKIE } = await import(
  "../integrations/auth/oidcAuth.js"
);

const SRC = path.resolve(__dirname, "..");
const WEB = path.resolve(__dirname, "../../../pulsepay-web/src");
const strip = (t: string) =>
  t.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "").replace(/^[ \t]*\/\/.*$/gm, "");
const read = (rel: string) => strip(fs.readFileSync(path.join(SRC, rel), "utf8"));
const readWeb = (rel: string) => strip(fs.readFileSync(path.join(WEB, rel), "utf8"));

const routes = read("routes/routes.ts");

// ─────────────────────────────────────────────────────────────────────────────
// 1. Session and cookie scope separation
// ─────────────────────────────────────────────────────────────────────────────

describe("the two audiences have two cookies", () => {
  it("names the customer session for what it is", () => {
    const oidc = read("integrations/auth/oidcAuth.ts");
    expect(USER_SESSION_COOKIE).toBe("pulse_user_session");
    expect(oidc).toContain("name: USER_SESSION_COOKIE");
  });

  it("names the admin session separately", () => {
    expect(ADMIN_SESSION_COOKIE).toBe("pulse_admin_session");
    expect(ADMIN_SESSION_COOKIE).not.toBe(USER_SESSION_COOKIE);
  });

  it("scopes the admin cookie to a path the consumer routes are not under", () => {
    // This is the isolation. Browsers scope cookies by path, so the admin credential
    // is simply not attached to /api/transfers or /api/auth/user.
    expect(ADMIN_SESSION_PATH).toBe("/api/admin");
    for (const consumerPath of [
      "/api/auth/user",
      "/api/transfers/internal",
      "/api/wallet",
      "/api/cards",
      "/api/transactions/statement",
    ]) {
      expect(consumerPath.startsWith(ADMIN_SESSION_PATH)).toBe(false);
    }
    // And every admin route is under it.
    for (const adminPath of ["/api/admin/users", "/api/admin/stats", "/api/admin/session"]) {
      expect(adminPath.startsWith(ADMIN_SESSION_PATH)).toBe(true);
    }
  });

  it("keeps no admin state on the customer session", () => {
    expect(routes).not.toContain("adminOtpVerified = true");
    expect(routes).not.toContain("adminLastActivity = Date.now()");
  });
});

describe("renaming the customer cookie does not sign anyone out", () => {
  const shim = (cookieHeader?: string) => {
    const req: any = { headers: cookieHeader ? { cookie: cookieHeader } : {} };
    let called = false;
    legacySessionCookieShim(req, {} as any, () => {
      called = true;
    });
    expect(called).toBe(true);
    return req.headers.cookie as string | undefined;
  };

  it("presents an existing connect.sid under the new name", () => {
    const out = shim(`${LEGACY_SESSION_COOKIE}=s%3Aabc.def`);
    expect(out).toContain(`${USER_SESSION_COOKIE}=s%3Aabc.def`);
    // The original is left alone; logout clears it explicitly.
    expect(out).toContain(`${LEGACY_SESSION_COOKIE}=s%3Aabc.def`);
  });

  it("leaves the request alone when the new cookie is already present", () => {
    const header = `${USER_SESSION_COOKIE}=new; ${LEGACY_SESSION_COOKIE}=old`;
    expect(shim(header)).toBe(header);
  });

  it("cannot invent a session that was not there", () => {
    expect(shim(undefined)).toBeUndefined();
    expect(shim("other=1")).toBe("other=1");
    // An empty legacy value is not a session either.
    expect(shim(`${LEGACY_SESSION_COOKIE}=`)).toBe(`${LEGACY_SESSION_COOKIE}=`);
  });

  it("does not copy some other cookie that merely contains the name", () => {
    const header = "not_connect.sid=nope";
    expect(shim(header)).toBe(header);
  });
});

describe("logout ends both credentials", () => {
  const auth = read("localAuth.ts");

  it("clears the customer cookie, the legacy name, and the admin cookie", () => {
    expect(auth).toContain("res.clearCookie(USER_SESSION_COOKIE)");
    expect(auth).toContain("res.clearCookie(LEGACY_SESSION_COOKIE)");
    expect(auth).toContain("clearAdminSessionCookie(res)");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. The admin session cookie itself
// ─────────────────────────────────────────────────────────────────────────────

describe("the admin session cookie", () => {
  const NOW = 1_760_000_000_000;

  /*
   * The client the cookie is bound to.
   *
   * The cookie now carries the address and a hash of the browser it was issued to, both
   * inside the signature, so every mint needs one. `bindingOf(req)` is what produces
   * these in the real code.
   */
  const CLIENT = { ip: "203.0.113.7", uaHash: "Zm9vYmFyYmF6cXV4" };

  it("round-trips a claim", () => {
    const value = mintAdminSession({ userId: "admin-1", verifiedAt: NOW, lastActivityAt: NOW, ...CLIENT })!;
    const claim = readAdminSession(value, NOW + 1_000);
    expect(claim?.userId).toBe("admin-1");
  });

  it("rejects a tampered user id", () => {
    const value = mintAdminSession({ userId: "admin-1", verifiedAt: NOW, lastActivityAt: NOW, ...CLIENT })!;
    const parts = value.split(".");
    parts[0] = Buffer.from("someone-else", "utf8").toString("base64url");
    expect(readAdminSession(parts.join("."), NOW)).toBeNull();
  });

  it("rejects an extended expiry, because the timestamps are signed", () => {
    const value = mintAdminSession({ userId: "admin-1", verifiedAt: NOW, lastActivityAt: NOW, ...CLIENT })!;
    const parts = value.split(".");
    parts[1] = String(NOW + ADMIN_SESSION_TTL_MS);
    expect(readAdminSession(parts.join("."), NOW)).toBeNull();
  });

  it("expires eight hours after two-factor, however active the admin is", () => {
    // Activity extends the idle window, never the hard life.
    const value = mintAdminSession({
      userId: "admin-1",
      verifiedAt: NOW,
      lastActivityAt: NOW + ADMIN_SESSION_TTL_MS - 1_000,
      ...CLIENT,
    })!;
    expect(readAdminSession(value, NOW + ADMIN_SESSION_TTL_MS - 500)).not.toBeNull();
    expect(readAdminSession(value, NOW + ADMIN_SESSION_TTL_MS)).toBeNull();
  });

  it("expires after fifteen idle minutes even inside that window", () => {
    const value = mintAdminSession({ userId: "admin-1", verifiedAt: NOW, lastActivityAt: NOW, ...CLIENT })!;
    expect(readAdminSession(value, NOW + ADMIN_IDLE_TIMEOUT_MS - 1_000)).not.toBeNull();
    expect(readAdminSession(value, NOW + ADMIN_IDLE_TIMEOUT_MS)).toBeNull();
  });

  it("rejects a timestamp in the future", () => {
    const value = mintAdminSession({
      userId: "admin-1",
      verifiedAt: NOW + 10 * 60_000,
      lastActivityAt: NOW + 10 * 60_000,
      ...CLIENT,
    })!;
    expect(readAdminSession(value, NOW)).toBeNull();
  });

  it("will not accept a token minted for another purpose", () => {
    // The purpose string is inside the signature, so an admin bearer token from
    // admin-token.ts cannot be presented here.
    const parts = mintAdminSession({ userId: "a", verifiedAt: NOW, lastActivityAt: NOW, ...CLIENT })!.split(".");
    // Index 5: the payload is id.verified.activity.ip.uaHash.purpose.signature.
    parts[5] = "admin-session";
    expect(readAdminSession(parts.join("."), NOW)).toBeNull();
  });

  it("refuses to mint or verify without an adequately strong secret", () => {
    const original = process.env.SESSION_SECRET;
    const value = mintAdminSession({ userId: "a", verifiedAt: NOW, lastActivityAt: NOW, ...CLIENT })!;
    process.env.SESSION_SECRET = "short";
    expect(mintAdminSession({ userId: "a", verifiedAt: NOW, lastActivityAt: NOW, ...CLIENT })).toBeNull();
    expect(readAdminSession(value, NOW)).toBeNull();
    process.env.SESSION_SECRET = original;
  });

  it("rejects malformed input without throwing", () => {
    for (const bad of ["", "a", "a.b", "a.b.c", "a.b.c.d", "....", "a.b.c.d.e.f"]) {
      expect(readAdminSession(bad, NOW)).toBeNull();
    }
    expect(readAdminSession(undefined, NOW)).toBeNull();
  });

  it("reads the cookie with or without cookie-parser having run", () => {
    const value = mintAdminSession({ userId: "a", verifiedAt: NOW, lastActivityAt: NOW, ...CLIENT })!;
    expect(adminSessionCookieValue({ cookies: { [ADMIN_SESSION_COOKIE]: value } } as any)).toBe(value);
    expect(
      adminSessionCookieValue({
        headers: { cookie: `other=1; ${ADMIN_SESSION_COOKIE}=${value}; more=2` },
      } as any),
    ).toBe(value);
    expect(adminSessionCookieValue({ headers: {} } as any)).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. A customer cannot reach, or be told about, the admin surface
// ─────────────────────────────────────────────────────────────────────────────

describe("the admin gate", () => {
  const gate = (() => {
    const at = routes.indexOf("const isAdminMiddleware");
    return routes.slice(at, routes.indexOf("\n  };", at));
  })();

  it("requires the admin cookie, and that it names the session's own user", () => {
    expect(gate).toContain("readAdminSessionForRequest(req)");
    expect(gate).toContain("claim.userId !== userId");
  });

  it("no longer exempts super-admins from the second factor", () => {
    /*
     * The bypass was:
     *
     *     if (adminUser.isSuperAdmin) {
     *       (req.session as any).adminLastActivity = Date.now();
     *       return next();
     *     }
     *
     * sitting ABOVE the OTP check, so the most privileged accounts on the platform
     * were the only ones that skipped its second factor.
     *
     * `isSuperAdmin` still appears in the gate — it is part of "does this account
     * hold admin rights at all" — so the assertion targets the bypass shape, not the
     * word.
     */
    expect(gate).not.toMatch(/if \(adminUser\.isSuperAdmin\)/);
    expect(gate).not.toMatch(/isSuperAdmin\)\s*\{[\s\S]{0,120}?return next\(\)/);
    // The only permitted use: requiring one of the two admin flags to be present.
    expect(gate).toContain("!adminUser.isAdmin && !adminUser.isSuperAdmin");
    // And the sole `next()` in the gate is after the cookie check.
    const cookieAt = gate.indexOf("readAdminSessionForRequest(req)");
    const nextAt = gate.lastIndexOf("next();");
    expect(cookieAt).toBeGreaterThan(-1);
    expect(nextAt).toBeGreaterThan(cookieAt);
  });

  it("no longer accepts any of the three parallel OTP records", () => {
    expect(gate).not.toContain("adminVerifiedMap");
    expect(gate).not.toContain("adminOtpVerifiedAt");
    expect(gate).not.toContain("sessionVerified");
  });

  it("answers a non-admin with the same 404 an unknown path returns", () => {
    // 403 "Admin access required." confirmed both that the route exists and what it
    // is for, to anybody with an account.
    expect(gate).not.toContain("Admin access required.");
    expect(gate).toContain('res.status(404).json({ message: "Not found" })');
  });

  it("records the attempt even though it discloses nothing to the caller", () => {
    expect(gate).toContain('logSecurityEvent("admin_forbidden"');
    expect(gate).toContain('logSecurityEvent("admin_suspicious"');
  });
});

describe("the role middlewares", () => {
  /*
   * These were four hand-copied bodies and are now one factory. The assertions moved
   * with them: instead of checking the same ordering four times, each property is
   * checked once against `requireAdminRole`, plus a check that every role middleware
   * is in fact built from it — which is the part that would silently regress if
   * somebody hand-wrote a fifth gate.
   */
  const factory = (() => {
    const at = routes.indexOf("const requireAdminRole = (");
    expect(at, "requireAdminRole not found").toBeGreaterThan(-1);
    return routes.slice(at, routes.indexOf("\n  };", at));
  })();

  const rolesSrc = (() => {
    const at = routes.indexOf("const requireAdminRole = (");
    return routes.slice(at, routes.indexOf("const isCardAdminMiddleware") + 400);
  })();

  it("checks the admin session before it considers the bootstrap identity", () => {
    const cookieAt = factory.indexOf("readAdminSessionForRequest(req)");
    const bypassAt = factory.indexOf("isBootstrapSuperAdmin(userId)");
    expect(cookieAt, "the role gate does not check the admin session").toBeGreaterThan(-1);
    // 24 routes use a role middleware WITHOUT isAdminMiddleware in front, and
    // ADMIN_USER_ID short-circuited before any second factor.
    expect(cookieAt, "the role gate checks the bypass first").toBeLessThan(bypassAt);
  });

  it("only consults the bootstrap identity when a gate opts in", () => {
    // `if (isBootstrapSuperAdmin(userId)) return next();` in all four bodies meant the
    // env var satisfied finance, support and card too.
    expect(factory).toContain("options.allowBootstrap && isBootstrapSuperAdmin(userId)");
  });

  it("records every use of the bootstrap identity", () => {
    expect(factory).toContain('logSecurityEvent("admin_bootstrap_role_use"');
  });

  for (const [name, expected] of [
    ["isSuperAdminMiddleware", "{ allowBootstrap: true }"],
    ["isFinanceAdminMiddleware", null],
    ["isComplianceAdminMiddleware", null],
    ["isSupportAdminMiddleware", null],
    ["isCardAdminMiddleware", null],
  ] as const) {
    it(`${name} is built from the shared gate${expected ? " and opts into the bootstrap identity" : " without a bootstrap bypass"}`, () => {
      const at = rolesSrc.indexOf(`const ${name} = `);
      expect(at, `${name} is not defined via requireAdminRole`).toBeGreaterThan(-1);
      const line = rolesSrc.slice(at, rolesSrc.indexOf("\n", at));
      expect(line, name).toContain("requireAdminRole(");
      if (expected) expect(line, name).toContain(expected);
      else expect(line, `${name} must not accept the ADMIN_USER_ID bypass`).not.toContain("allowBootstrap");
    });
  }

  it("no longer lets a bare isAdmin stand in for the support or card role", () => {
    // `userRecord?.isSuperAdmin || userRecord?.isAdmin || userRecord?.isSupportAdmin`
    // — a role every admin already holds granted the role that was meant to narrow it.
    const support = rolesSrc.slice(rolesSrc.indexOf("const isSupportAdminMiddleware"));
    const card = rolesSrc.slice(rolesSrc.indexOf("const isCardAdminMiddleware"));
    expect(support.slice(0, support.indexOf("\n"))).not.toMatch(/u\?\.isAdmin/);
    expect(card.slice(0, card.indexOf("\n"))).not.toMatch(/u\?\.isAdmin/);
  });

  it("none of them name the role they guard in a refusal", () => {
    expect(rolesSrc).not.toContain("Finance Admin access required");
    expect(rolesSrc).not.toContain("Support Admin access required");
    expect(rolesSrc).not.toContain("Card Admin access required");
    expect(rolesSrc).not.toContain("You do not have permission to access this section.");
  });
});

describe("GET /api/admin/session tells the truth without renewing anything", () => {
  const body = (() => {
    const at = routes.indexOf('app.get("/api/admin/session"');
    return routes.slice(at, routes.indexOf("\n  });", at));
  })();

  it("derives its answer from the admin cookie alone", () => {
    expect(body).toContain("readAdminSessionForRequest(req)");
  });

  it("names the reason it is refusing, so the console can stop saying 'sign in again'", () => {
    // An administrator being bounced repeatedly could not tell an expired session from a
    // terminated binding from a cookie the browser never stored. Nor could I.
    expect(body).toContain("reason");
    expect(body).toContain("adminSession.reason");
    expect(body).toContain("ipDrift");
  });

  it("no longer reports a super-admin as verified without a second factor", () => {
    // `const otpVerified = isSuperAdmin || dbVerified || mapVerified || sessionVerified;`
    expect(body).not.toContain("isSuperAdmin || dbVerified");
    expect(body).not.toContain("mapVerified");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Hostname separation
// ─────────────────────────────────────────────────────────────────────────────

describe("hostname separation", () => {
  const ORIGINAL = process.env.ADMIN_HOST;

  /** Run the guard and report what it did. */
  function call(host: string, urlPath: string) {
    const req: any = { headers: { host }, path: urlPath };
    let nexted = false;
    let status = 0;
    let body: any;
    const res: any = {
      status(c: number) {
        status = c;
        return res;
      },
      json(b: any) {
        body = b;
        return res;
      },
      type() {
        return res;
      },
      send(b: any) {
        body = b;
        return res;
      },
    };
    adminHostGuard(req, res, () => {
      nexted = true;
    });
    return { nexted, status, body };
  }

  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.ADMIN_HOST;
    else process.env.ADMIN_HOST = ORIGINAL;
  });

  it("is off by default, so nothing changes until an operator sets it", () => {
    delete process.env.ADMIN_HOST;
    expect(configuredAdminHost()).toBeNull();
    expect(call("pulsepay.com.ng", "/api/admin/users").nexted).toBe(true);
    expect(call("pulsepay.com.ng", "/admin").nexted).toBe(true);
  });

  /*
   * Admin console HTML on the customer host must be INDISTINGUISHABLE from any other
   * unknown path — which means falling through to the SPA, not a special 404.
   *
   * This used to assert the opposite. The guard answered /admin and /admin-login with
   * a 61-byte unstyled 404 while every other unknown path returned the 4 KB app
   * shell, so the difference itself announced that those paths were handled
   * specially, and a scanner could infer an admin surface existed. Hiding something
   * by responding to it differently does not hide it.
   *
   * It is safe to fall through because the customer and admin apps are now separate
   * builds: the customer deployment contains no admin code, so /admin renders the
   * ordinary customer NotFound page.
   */
  it("lets admin console HTML fall through on the customer host, indistinguishably", () => {
    process.env.ADMIN_HOST = "admin.pulsepay.com.ng";
    for (const p of ["/admin", "/admin-login", "/admin/accept-invite"]) {
      const r = call("pulsepay.com.ng", p);
      expect(r.nexted, p).toBe(true);
      expect(r.status, p).toBe(0);
    }
    // Identical treatment to a path nobody has ever routed.
    const unknown = call("pulsepay.com.ng", "/xyzzy");
    expect(unknown.nexted).toBe(true);
    expect(unknown.status).toBe(0);
  });

  /*
   * The admin API is deliberately NOT hostname-gated, and this used to be the
   * opposite assertion.
   *
   * Gating it took the console down in production. The console is a static build on
   * its own host (admin.pulsepay.com.ng, a different platform) and the API it calls
   * lives on the customer host, so every /api/admin/* request arrives with
   * `Host: pulsepay.com.ng` and was answered 404 — while no request ever arrives with
   * `Host: admin.pulsepay.com.ng`, because that name never reaches this server. The
   * endpoint was unreachable from everywhere, so the console could render its login
   * form and never complete the second factor.
   *
   * Hostname gating assumed the console and its API shared an origin. That was true
   * when it was written and stopped being true when the console moved hosts.
   *
   * This gate was never an authentication boundary — a Host header is client-supplied
   * — and the real gate is untouched: every /api/admin/* route still needs the
   * `pulse_admin_session` capability cookie alongside the customer session, naming the
   * same person, plus a verified second factor. Cross-origin reads are stopped by the
   * CORS allowlist, which names the admin origin only.
   */
  it("does not hostname-gate the admin API, which would break the console", () => {
    process.env.ADMIN_HOST = "admin.pulsepay.com.ng";
    for (const p of ["/api/admin/users", "/api/admin/session", "/api/admin/otp/verify"]) {
      const r = call("pulsepay.com.ng", p);
      expect(r.nexted, p).toBe(true);
      expect(r.status, p).toBe(0);
    }
  });

  it("serves the admin surface on the admin host", () => {
    process.env.ADMIN_HOST = "admin.pulsepay.com.ng";
    expect(call("admin.pulsepay.com.ng", "/admin").nexted).toBe(true);
    expect(call("admin.pulsepay.com.ng", "/api/admin/users").nexted).toBe(true);
  });

  it("ignores the port, which a browser includes", () => {
    process.env.ADMIN_HOST = "admin.pulsepay.com.ng";
    expect(call("admin.pulsepay.com.ng:443", "/admin").nexted).toBe(true);
  });

  it("keeps the customer app off the admin host as well", () => {
    // The separation runs both ways: the admin origin holds the admin cookie, so a
    // customer page served there would be the one reaching for the better credential.
    process.env.ADMIN_HOST = "admin.pulsepay.com.ng";
    expect(call("admin.pulsepay.com.ng", "/dashboard").nexted).toBe(false);
    expect(call("admin.pulsepay.com.ng", "/api/transfers/internal").nexted).toBe(false);
  });

  it("still allows the health check and the console's own auth calls there", () => {
    process.env.ADMIN_HOST = "admin.pulsepay.com.ng";
    for (const p of ["/health", "/api/health", "/api/auth/login", "/api/auth/logout", "/assets/x.js"]) {
      expect(call("admin.pulsepay.com.ng", p).nexted, p).toBe(true);
    }
  });

  it("answers a blocked API path with JSON and a blocked HTML path with HTML", () => {
    process.env.ADMIN_HOST = "admin.pulsepay.com.ng";
    /*
     * Only the reverse direction still blocks anything, so both cases are on the
     * admin host now. The content type matters: a fetch() caller parsing an HTML
     * error page as JSON gets a confusing syntax error instead of a clear 404.
     */
    expect(call("admin.pulsepay.com.ng", "/api/transfers/internal").body).toEqual({
      message: "Not found",
    });
    expect(String(call("admin.pulsepay.com.ng", "/dashboard").body)).toContain("404");
  });

  /*
   * The scenario that actually took the console down, stated as a test.
   *
   * The admin console is served from admin.pulsepay.com.ng by a different platform.
   * Its API base is the customer host, so its requests reach this server with
   * `Host: pulsepay.com.ng`. If the admin API is ever hostname-gated again, this is
   * the request that 404s, and the symptom is that admin sign-in gets as far as the
   * password step and then cannot complete the second factor.
   */
  it("lets the cross-origin admin console reach its own API", () => {
    process.env.ADMIN_HOST = "admin.pulsepay.com.ng";
    // Exactly what the Vercel-hosted console sends to the Railway-hosted API.
    const r = call("pulsepay.com.ng", "/api/admin/otp/verify");
    expect(r.nexted).toBe(true);
    expect(r.status).toBe(0);
  });

  it("recognises every admin path shape", () => {
    expect(isAdminPath("/admin")).toBe(true);
    expect(isAdminPath("/admin-login")).toBe(true);
    expect(isAdminPath("/admin/accept-invite")).toBe(true);
    expect(isAdminPath("/api/admin/users")).toBe(true);
    expect(isAdminPath("/dashboard")).toBe(false);
    expect(isAdminPath("/api/auth/user")).toBe(false);
    // Not fooled by a prefix that merely starts the same way.
    expect(isAdminPath("/administrator")).toBe(false);
    expect(isAdminPath("/api/administrative")).toBe(false);
  });

  it("runs before the routes, so a 404 costs nothing", () => {
    const app = read("app.ts");
    const guardAt = app.indexOf("app.use(adminHostGuard)");
    const headersAt = app.indexOf("app.use(securityHeaders)");
    const limiterAt = app.indexOf('app.use("/api/", generalApiLimiter)');
    expect(guardAt).toBeGreaterThan(-1);
    expect(guardAt).toBeLessThan(headersAt);
    expect(guardAt).toBeLessThan(limiterAt);
  });

  it("puts the cookie shim before the guard, and both before the session", () => {
    const app = read("app.ts");
    expect(app.indexOf("app.use(legacySessionCookieShim)")).toBeLessThan(
      app.indexOf("app.use(adminHostGuard)"),
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. The client never sends a customer to admin, nor an admin token to a customer route
// ─────────────────────────────────────────────────────────────────────────────

describe("the web client", () => {
  const queryClient = readWeb("lib/queryClient.ts");
  const customerApp = readWeb("CustomerApp.tsx");
  const adminApp = readWeb("AdminApp.tsx");
  const adminHeaders = readWeb("lib/adminHeaders.admin.ts");

  it("attaches the admin bearer token only to admin URLs", () => {
    // It was sent on EVERY request, so an 8-hour admin credential was published to
    // ~300 consumer endpoints, only four of which can even use it.
    // The implementation moved to a build-swappable module so it is absent from the
    // customer bundle entirely, not merely unreachable within it.
    expect(adminHeaders).toContain("function isAdminApiUrl");
    expect(queryClient).toContain("adminHeadersFor(url)");
    expect(queryClient).toContain('from "@admin-headers"');
    expect(queryClient).not.toMatch(/\.\.\.getCrossOriginAdminHeaders\(\),/);
    expect(queryClient).not.toContain("headers: getCrossOriginAdminHeaders(),");
  });

  it("recognises admin URLs relative and absolute", () => {
    // Mirrors the implementation, which strips an origin before testing the path.
    const isAdmin = (u: string) => {
      const p = u.startsWith("http") ? u.replace(/^https?:\/\/[^/]+/, "") : u;
      return p.startsWith("/api/admin/") || p === "/api/admin";
    };
    expect(isAdmin("/api/admin/users")).toBe(true);
    expect(isAdmin("https://pulsepay.com.ng/api/admin/session")).toBe(true);
    expect(isAdmin("/api/auth/user")).toBe(false);
    expect(isAdmin("https://pulsepay.com.ng/api/transfers/internal")).toBe(false);
    // Not fooled by a consumer path that contains the word.
    expect(isAdmin("/api/support/admin-notes")).toBe(false);
  });

  it("never redirects a visitor to the admin login on a hostname guess", () => {
    /*
     * `_isAdminHost` was `hostname.endsWith(".vercel.app") || hostname === "admin..." ||
     * VITE_API_BASE_URL === "https://pulsepay.com.ng"`, and `/` then did
     * window.location.replace("/admin-login") — for anyone, signed in or not.
     */
    expect(customerApp).not.toContain("_isAdminHost");
    expect(customerApp).not.toContain("function AdminRedirect");
    expect(customerApp).not.toContain('endsWith(".vercel.app")');
    /*
     * The runtime flag is gone as well. `/` used to be
     * `IS_ADMIN_PORTAL_BUILD ? AdminLogin : Home`, so one variable decided which
     * product a deployment was — and set on the wrong deployment it published the
     * internal console on the customer domain. The customer bundle now has no admin
     * component to render under any condition.
     */
    expect(customerApp).not.toContain("VITE_ADMIN_PORTAL");
    expect(customerApp).not.toContain("IS_ADMIN_PORTAL_BUILD =");
    expect(customerApp).toContain('<Route path="/" component={Home} />');
  });

  it("sends an unauthenticated visitor to the customer login", () => {
    const protectedAt = customerApp.indexOf("function ProtectedRoute");
    const body = customerApp.slice(protectedAt, protectedAt + 900);
    expect(body).toContain('navigate("/login")');
    expect(body).not.toContain("/admin");
  });

  /*
   * The customer app must NOT special-case /admin.
   *
   * It used to carry `<Route path="/admin/:rest*" component={NotFound} />` so an
   * unknown admin path did not render customer chrome. With the bundles split that
   * is now backwards: any special handling makes /admin distinguishable from an
   * ordinary unknown path, and the difference is what tells a scanner an admin
   * surface exists. Falling through to the same catch-all as /xyzzy is the point.
   */
  it("does not special-case any admin path in the customer app", () => {
    expect(customerApp).not.toContain('path="/admin');
    expect(customerApp).not.toContain("AdminLogin");
    expect(customerApp).not.toContain("AdminProtectedRoute");
    expect(customerApp).not.toContain("pages/Admin");
  });

  it("asks its own API base whether the visitor is an admin", () => {
    // It was hardcoded to https://pulsepay.com.ng, so a preview deployment answered
    // its own admin guard from production's session.
    expect(adminApp).toContain("`${API_BASE}/api/admin/session`");
    expect(adminApp).not.toContain('fetch("https://pulsepay.com.ng/api/admin/session"');
  });
});


/**
 * The admin session is bound to the client that completed two-factor.
 *
 * Stealing the cookie is no longer sufficient: the address and the browser it was issued
 * to are inside the signature, so a replay from anywhere else does not verify. The
 * operational cost is real and intended — an admin whose address changes mid-session is
 * signed out and has to complete two-factor again, which is why the console belongs on a
 * static corporate egress or a ZTNA tunnel.
 */
describe("the admin session is bound to one client", () => {
  const NOW = 1_760_000_000_000;

  const request = (over: { ip?: string; ua?: string; cookie?: string } = {}) =>
    ({
      ip: over.ip ?? "203.0.113.7",
      headers: {
        "user-agent": over.ua ?? "Mozilla/5.0 (Macintosh) AdminConsole/1",
        ...(over.cookie ? { cookie: `${ADMIN_SESSION_COOKIE}=${over.cookie}` } : {}),
      },
      cookies: {},
    }) as any;

  /** Mint a cookie the way the OTP route does: bound to the request that verified. */
  const cookieFor = (req: any, userId = "admin-1") =>
    mintAdminSession({ userId, verifiedAt: NOW, lastActivityAt: NOW, ...bindingOf(req) })!;

  it("derives the binding from req.ip, never from a caller-supplied header", () => {
    /*
     * The proxy APPENDS to X-Forwarded-For rather than replacing it, so its left-most
     * entry is whatever the client sent. Reading it is how an allowlist elsewhere in this
     * codebase became spoofable.
     */
    const spoofed = request({ ip: "203.0.113.7" });
    spoofed.headers["x-forwarded-for"] = "10.0.0.1, 203.0.113.7";
    expect(bindingOf(spoofed).ip).toBe("203.0.113.7");
  });

  it("hashes the User-Agent rather than storing it", () => {
    const binding = bindingOf(request({ ua: "Mozilla/5.0 (Macintosh) AdminConsole/1" }));
    expect(binding.uaHash).not.toContain("Mozilla");
    expect(binding.uaHash.length).toBeLessThanOrEqual(16);
    // Same browser, same hash — the comparison has to be stable.
    expect(bindingOf(request({ ua: "Mozilla/5.0 (Macintosh) AdminConsole/1" })).uaHash).toBe(binding.uaHash);
  });

  it("accepts the cookie from the client it was issued to", () => {
    const req = request();
    const result = readAdminSessionForRequest(request({ cookie: cookieFor(req) }), NOW + 1_000);
    expect(result.ok).toBe(true);
    expect(result.claim?.userId).toBe("admin-1");
  });

  /*
   * ── Address changes ────────────────────────────────────────────────────────
   *
   * These three cases exist because the first version of this control terminated the
   * session on any address change, and that locked the operator out of their own console:
   * carrier NAT hands a phone on mobile data a new public address every few minutes, so
   * signing in, working, and being silently signed out was the normal cycle.
   *
   * The strict behaviour is still here and still correct — but only where the deployment
   * can hold an address still, which is the same precondition the IP allowlist has.
   */
  const withIpBinding = <T>(mode: string | undefined, fn: () => T): T => {
    const previous = process.env.ADMIN_SESSION_IP_BINDING;
    if (mode === undefined) delete process.env.ADMIN_SESSION_IP_BINDING;
    else process.env.ADMIN_SESSION_IP_BINDING = mode;
    try {
      return fn();
    } finally {
      if (previous === undefined) delete process.env.ADMIN_SESSION_IP_BINDING;
      else process.env.ADMIN_SESSION_IP_BINDING = previous;
    }
  };

  it("by default honours a changed address, and reports the drift", () => {
    // The default cannot be the mode that signs the real administrator out on 4G.
    const cookie = cookieFor(request({ ip: "203.0.113.7" }));
    const result = withIpBinding(undefined, () =>
      readAdminSessionForRequest(request({ ip: "198.51.100.4", cookie }), NOW + 1_000),
    );
    expect(result.ok).toBe(true);
    expect(result.claim?.userId).toBe("admin-1");
    // Reported, not discarded: the case strict mode used to block is now visible instead.
    expect(result.ipDrift).toBe(true);
  });

  it("does not report drift when the address is unchanged", () => {
    const req = request({ ip: "203.0.113.7" });
    const result = withIpBinding(undefined, () =>
      readAdminSessionForRequest(request({ ip: "203.0.113.7", cookie: cookieFor(req) }), NOW + 1_000),
    );
    expect(result.ok).toBe(true);
    expect(result.ipDrift).toBeUndefined();
  });

  it("terminates the session when the address changes, in strict mode", () => {
    const cookie = cookieFor(request({ ip: "203.0.113.7" }));
    const result = withIpBinding("strict", () =>
      readAdminSessionForRequest(request({ ip: "198.51.100.4", cookie }), NOW + 1_000),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("ip_changed");
    expect(result.claim).toBeNull();
  });

  it("ignores the address entirely when binding is off", () => {
    const cookie = cookieFor(request({ ip: "203.0.113.7" }));
    const result = withIpBinding("off", () =>
      readAdminSessionForRequest(request({ ip: "198.51.100.4", cookie }), NOW + 1_000),
    );
    expect(result.ok).toBe(true);
    expect(result.ipDrift).toBeUndefined();
  });

  it("only recognises the two documented modes, so a typo cannot silently disable it", () => {
    // `ADMIN_SESSION_IP_BINDING=Strict` must not fall through to "off".
    expect(withIpBinding("STRICT", () => adminIpBindingMode())).toBe("strict");
    expect(withIpBinding("nonsense", () => adminIpBindingMode())).toBe("observe");
    expect(withIpBinding("", () => adminIpBindingMode())).toBe("observe");
  });

  it("checks the browser BEFORE the address, so the stronger finding wins", () => {
    /*
     * A request that changed both must be reported as a browser change, which terminates.
     * If the address were checked first, the default mode would return the weaker verdict —
     * drift, allowed — and the browser change would never be seen.
     */
    const cookie = cookieFor(request({ ip: "203.0.113.7", ua: "AdminConsole/1" }));
    const result = withIpBinding(undefined, () =>
      readAdminSessionForRequest(
        request({ ip: "198.51.100.4", ua: "AdminConsole/2", cookie }),
        NOW + 1_000,
      ),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("user_agent_changed");
  });

  it("still terminates on a changed browser in every mode", () => {
    // No legitimate session changes its User-Agent mid-flight, so this is not a mode.
    for (const mode of [undefined, "strict", "off"] as const) {
      const cookie = cookieFor(request({ ua: "AdminConsole/1" }));
      const result = withIpBinding(mode, () =>
        readAdminSessionForRequest(request({ ua: "AdminConsole/2", cookie }), NOW + 1_000),
      );
      expect(result.ok, String(mode)).toBe(false);
      expect(result.reason, String(mode)).toBe("user_agent_changed");
    }
  });

  it("terminates the session when the browser changes", () => {
    const cookie = cookieFor(request({ ua: "AdminConsole/1" }));
    const result = readAdminSessionForRequest(request({ ua: "AdminConsole/2", cookie }), NOW + 1_000);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("user_agent_changed");
  });

  it("distinguishes a missing cookie from a forged one, so the log can say which", () => {
    expect(readAdminSessionForRequest(request(), NOW).reason).toBe("absent");
    expect(readAdminSessionForRequest(request({ cookie: "not-a-cookie" }), NOW).reason).toBe("invalid");
  });

  it("cannot have its binding stripped, because the fields are signed", () => {
    // Removing the two binding fields to escape the check has to break the signature.
    const parts = cookieFor(request()).split(".");
    expect(parts).toHaveLength(7);
    const stripped = [parts[0], parts[1], parts[2], parts[5], parts[6]].join(".");
    expect(readAdminSession(stripped, NOW)).toBeNull();
  });

  it("cannot have its binding rewritten to the attacker's own address", () => {
    const parts = cookieFor(request({ ip: "203.0.113.7" })).split(".");
    parts[3] = Buffer.from("198.51.100.4", "utf8").toString("base64url");
    expect(readAdminSession(parts.join("."), NOW)).toBeNull();
  });

  it("still expires on time regardless of a matching binding", () => {
    const req = request();
    const cookie = cookieFor(req);
    // Idle window, then the hard two-factor life.
    expect(readAdminSessionForRequest(request({ cookie }), NOW + ADMIN_IDLE_TIMEOUT_MS).ok).toBe(false);
    expect(ADMIN_IDLE_TIMEOUT_MS).toBe(15 * 60 * 1000);
    expect(ADMIN_SESSION_TTL_MS).toBe(8 * 60 * 60 * 1000);
  });

  it("is enforced at the gate and at every role middleware, not just declared", () => {
    /*
     * Six places read this cookie. Enforcing the binding inside the shared reader is what
     * makes it impossible to add a seventh that forgets — so what is pinned here is that
     * none of them call the unbound reader any more.
     */
    expect(routes).not.toMatch(/readAdminSession\(adminSessionCookieValue\(req\)\)/);
    // Nothing in the route table may call the unbound reader. `readAdminSessionForRequest`
    // does not match this pattern; a bare `readAdminSession(` would.
    expect(routes).not.toMatch(/[^A-Za-z]readAdminSession\(/);
    const gate = routes.slice(
      routes.indexOf("const isAdminMiddleware"),
      routes.indexOf("const requireAdminRole"),
    );
    expect(gate).toContain("readAdminSessionForRequest(req)");
    /*
     * The five role middlewares share one body now, so the binding is read once on
     * their behalf. What has to hold is that all five are built from that body — the
     * role describe block below pins each one — and that the shared body reads the
     * bound cookie.
     */
    const factory = routes.slice(
      routes.indexOf("const requireAdminRole"),
      routes.indexOf("const isSuperAdminMiddleware"),
    );
    expect(factory).toContain("readAdminSessionForRequest(req).claim");
    expect(routes.match(/= requireAdminRole\(/g) ?? []).toHaveLength(5);
  });

  it("clears the cookie when the binding changed, so the console stops retrying it", () => {
    const gate = routes.slice(
      routes.indexOf("const isAdminMiddleware"),
      routes.indexOf("const isSuperAdminMiddleware"),
    );
    expect(gate).toContain("clearAdminSessionCookie(res)");
    expect(gate).toContain("ip_changed");
  });

  it("logs a binding failure as high severity, because it is not an ordinary timeout", () => {
    const gate = routes.slice(
      routes.indexOf("const isAdminMiddleware"),
      routes.indexOf("const isSuperAdminMiddleware"),
    );
    expect(gate).toContain("the client address changed mid-session");
    expect(gate).toContain('severity: rejection === "ip_changed"');
  });

  it("records an allowed address change instead of letting it pass unremarked", () => {
    // Under the default mode nothing is refused, so this event is the only trace. Without
    // it, relaxing the binding would have removed the control AND its evidence.
    const gate = routes.slice(
      routes.indexOf("const isAdminMiddleware"),
      routes.indexOf("const requireAdminRole"),
    );
    expect(gate).toContain("if (sessionResult.ipDrift)");
    expect(gate).toContain('logSecurityEvent("admin_session_ip_drift"');
  });

  it("does not clear the cookie for a drift, only for a real termination", () => {
    /*
     * Clearing it was half of why this was a lockout loop rather than a hiccup: the
     * console lost the credential on the first rotated address and could do nothing but
     * send the administrator back to sign in.
     */
    const gate = routes.slice(
      routes.indexOf("const isAdminMiddleware"),
      routes.indexOf("const requireAdminRole"),
    );

    /*
     * Scoped to the drift branch by matching its braces, not by slicing to the end of the gate.
     *
     * The old version took everything from `if (sessionResult.ipDrift)` onwards, which worked only
     * because that branch happened to be the last thing in the middleware. It stopped working when a
     * suspension check was added after it — and that check DOES clear the cookie, correctly: a
     * suspended admin's console credential should not survive the request that discovers it. The
     * property being asserted was always about the drift branch alone, so it now says so.
     */
    const start = gate.indexOf("if (sessionResult.ipDrift)");
    expect(start, "drift branch not found").toBeGreaterThan(-1);
    let depth = 0;
    let end = start;
    for (let i = gate.indexOf("{", start); i < gate.length; i += 1) {
      if (gate[i] === "{") depth += 1;
      else if (gate[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    const driftBlock = gate.slice(start, end);
    expect(driftBlock).toContain('logSecurityEvent("admin_session_ip_drift"');
    expect(driftBlock).not.toContain("clearAdminSessionCookie");
  });

  it("DOES clear the cookie for a suspended admin, which is a real termination", () => {
    /*
     * The other half of the same rule, so the exemption above cannot be read as "clearing the cookie
     * is never right". A suspended staff record means console access has been revoked; leaving the
     * credential in the browser would let the console keep retrying with something that can no longer
     * work, and re-authenticating is exactly what should be required if the suspension is lifted.
     */
    const gate = routes.slice(
      routes.indexOf("const isAdminMiddleware"),
      routes.indexOf("const requireAdminRole"),
    );
    const suspension = gate.slice(gate.indexOf('profile?.status === "SUSPENDED"'));
    expect(suspension.slice(0, 800)).toContain("clearAdminSessionCookie");
    expect(suspension.slice(0, 800)).toContain("ADMIN_SUSPENDED");
  });

  it("binds at the moment two-factor completes", () => {
    // The OTP route mints from the request, so the binding is the client that verified.
    expect(routes).toContain("setAdminSessionCookie(res, req, userId)");
  });
});
