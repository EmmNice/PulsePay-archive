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
const bridge = read("staff/staffAdminBridge.ts");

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
    expect(out).toContain(`${LEGACY_SESSION_COOKIE}=s%3Aabc.def`);
  });

  it("leaves the request alone when the new cookie is already present", () => {
    const header = `${USER_SESSION_COOKIE}=new; ${LEGACY_SESSION_COOKIE}=old`;
    expect(shim(header)).toBe(header);
  });

  it("cannot invent a session that was not there", () => {
    expect(shim(undefined)).toBeUndefined();
    expect(shim("other=1")).toBe("other=1");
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

describe("the admin session cookie", () => {
  const NOW = 1_760_000_000_000;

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
    const parts = mintAdminSession({ userId: "a", verifiedAt: NOW, lastActivityAt: NOW, ...CLIENT })!.split(".");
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

describe("the admin gate authenticates the standalone staff identity", () => {
  const gate = (() => {
    const at = routes.indexOf("const isAdminMiddleware");
    return routes.slice(at, routes.indexOf("\n  };", at));
  })();

  it("delegates to the staff bridge and never reads a customer session", () => {
    expect(gate).toContain("authenticateStaffAdmin(req, res)");
    expect(gate).not.toContain("getUserId(req)");
    expect(gate).not.toContain("db.select().from(users)");
  });

  it("requires a staff session — a customer cannot reach the console", () => {
    expect(bridge).toContain("resolveStaffSession(req)");
    expect(bridge).toContain('code: "ADMIN_2FA_REQUIRED"');
  });

  it("has no super-admin second-factor bypass and no parallel OTP records", () => {
    expect(bridge).not.toContain("adminVerifiedMap");
    expect(bridge).not.toMatch(/isSuperAdmin\)\s*\{[\s\S]{0,120}?return\b/);
  });

  it("re-reads the staff account every request, so suspension is immediate", () => {
    expect(bridge).toContain("getStaffAccountById(session.staffAccountId)");
    expect(bridge).toContain("staffConsoleAccess(account)");
  });

  it("records refused attempts via the audited security log, not just the console", () => {
    expect(bridge).toContain('logSecurityEvent("admin_forbidden"');
    expect(bridge).toContain('logSecurityEvent("admin_suspicious"');
  });
});

describe("the role middlewares", () => {
  const factory = (() => {
    const at = routes.indexOf("const requireAdminRole = (");
    expect(at, "requireAdminRole not found").toBeGreaterThan(-1);
    return routes.slice(at, routes.indexOf("\n  };", at));
  })();

  const rolesSrc = (() => {
    const at = routes.indexOf("const requireAdminRole = (");
    return routes.slice(at, routes.indexOf("const isExportAdminMiddleware") + 400);
  })();

  it("authenticates the staff session and authorises from staff roles", () => {
    expect(factory).toContain("authenticateStaffAdmin(req, res)");
    expect(factory).toContain("hasRole(req.staffFlags)");
  });

  it("has no ADMIN_USER_ID customer bootstrap bypass", () => {
    expect(factory).not.toContain("isBootstrapSuperAdmin");
    expect(factory).not.toContain('logSecurityEvent("admin_bootstrap_role_use"');
  });

  for (const name of [
    "isSuperAdminMiddleware",
    "isFinanceAdminMiddleware",
    "isComplianceAdminMiddleware",
    "isSupportAdminMiddleware",
    "isCardAdminMiddleware",
    "isExportAdminMiddleware",
  ] as const) {
    it(`${name} is built from the shared gate without a bootstrap bypass`, () => {
      const at = rolesSrc.indexOf(`const ${name} = `);
      expect(at, `${name} is not defined via requireAdminRole`).toBeGreaterThan(-1);
      const line = rolesSrc.slice(at, rolesSrc.indexOf("\n", at));
      expect(line, name).toContain("requireAdminRole(");
      expect(line, `${name} must not accept the ADMIN_USER_ID bypass`).not.toContain("allowBootstrap");
    });
  }

  it("no longer lets a bare isAdmin stand in for the support or card role", () => {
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

  it("derives its answer from the staff session alone", () => {
    expect(body).toContain("resolveStaffSession(req)");
    expect(body).not.toContain("db.select().from(users)");
  });

  it("reports super-admin from the staff roles, not a customer flag", () => {
    expect(body).toContain('roles.includes("super_admin")');
  });

  it("refuses a request with no staff session or a suspended account", () => {
    expect(body).toContain('reason: "not_logged_in"');
    expect(body).toContain("staffConsoleAccess(account)");
  });
});

describe("hostname separation", () => {
  const ORIGINAL = process.env.ADMIN_HOST;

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

  it("lets admin console HTML fall through on the customer host, indistinguishably", () => {
    process.env.ADMIN_HOST = "admin.pulsepay.com.ng";
    for (const p of ["/admin", "/admin-login", "/admin/accept-invite"]) {
      const r = call("pulsepay.com.ng", p);
      expect(r.nexted, p).toBe(true);
      expect(r.status, p).toBe(0);
    }
    const unknown = call("pulsepay.com.ng", "/xyzzy");
    expect(unknown.nexted).toBe(true);
    expect(unknown.status).toBe(0);
  });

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
    expect(call("admin.pulsepay.com.ng", "/api/transfers/internal").body).toEqual({
      message: "Not found",
    });
    expect(String(call("admin.pulsepay.com.ng", "/dashboard").body)).toContain("404");
  });

  it("lets the cross-origin admin console reach its own API", () => {
    process.env.ADMIN_HOST = "admin.pulsepay.com.ng";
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

describe("the web client", () => {
  const queryClient = readWeb("lib/queryClient.ts");
  const customerApp = readWeb("CustomerApp.tsx");
  const adminApp = readWeb("AdminApp.tsx");
  const adminHeaders = readWeb("lib/adminHeaders.admin.ts");

  it("attaches the admin bearer token only to admin URLs", () => {
    expect(adminHeaders).toContain("function isAdminApiUrl");
    expect(queryClient).toContain("adminHeadersFor(url)");
    expect(queryClient).toContain('from "@admin-headers"');
    expect(queryClient).not.toMatch(/\.\.\.getCrossOriginAdminHeaders\(\),/);
    expect(queryClient).not.toContain("headers: getCrossOriginAdminHeaders(),");
  });

  it("recognises admin URLs relative and absolute", () => {
    const isAdmin = (u: string) => {
      const p = u.startsWith("http") ? u.replace(/^https?:\/\/[^/]+/, "") : u;
      return p.startsWith("/api/admin/") || p === "/api/admin";
    };
    expect(isAdmin("/api/admin/users")).toBe(true);
    expect(isAdmin("https://pulsepay.com.ng/api/admin/session")).toBe(true);
    expect(isAdmin("/api/auth/user")).toBe(false);
    expect(isAdmin("https://pulsepay.com.ng/api/transfers/internal")).toBe(false);
    expect(isAdmin("/api/support/admin-notes")).toBe(false);
  });

  it("never redirects a visitor to the admin login on a hostname guess", () => {
    expect(customerApp).not.toContain("_isAdminHost");
    expect(customerApp).not.toContain("function AdminRedirect");
    expect(customerApp).not.toContain('endsWith(".vercel.app")');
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

  it("does not special-case any admin path in the customer app", () => {
    expect(customerApp).not.toContain('path="/admin');
    expect(customerApp).not.toContain("AdminLogin");
    expect(customerApp).not.toContain("AdminProtectedRoute");
    expect(customerApp).not.toContain("pages/Admin");
  });

  it("asks its own API base whether the visitor is a signed-in staff member", () => {
    expect(adminApp).toContain("`${API_BASE}/api/staff/auth/session`");
    expect(adminApp).not.toContain('fetch("https://pulsepay.com.ng/api/admin/session"');
  });
});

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

  const cookieFor = (req: any, userId = "admin-1") =>
    mintAdminSession({ userId, verifiedAt: NOW, lastActivityAt: NOW, ...bindingOf(req) })!;

  it("derives the binding from req.ip, never from a caller-supplied header", () => {
    const spoofed = request({ ip: "203.0.113.7" });
    spoofed.headers["x-forwarded-for"] = "10.0.0.1, 203.0.113.7";
    expect(bindingOf(spoofed).ip).toBe("203.0.113.7");
  });

  it("hashes the User-Agent rather than storing it", () => {
    const binding = bindingOf(request({ ua: "Mozilla/5.0 (Macintosh) AdminConsole/1" }));
    expect(binding.uaHash).not.toContain("Mozilla");
    expect(binding.uaHash.length).toBeLessThanOrEqual(16);
    expect(bindingOf(request({ ua: "Mozilla/5.0 (Macintosh) AdminConsole/1" })).uaHash).toBe(binding.uaHash);
  });

  it("accepts the cookie from the client it was issued to", () => {
    const req = request();
    const result = readAdminSessionForRequest(request({ cookie: cookieFor(req) }), NOW + 1_000);
    expect(result.ok).toBe(true);
    expect(result.claim?.userId).toBe("admin-1");
  });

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
    const cookie = cookieFor(request({ ip: "203.0.113.7" }));
    const result = withIpBinding(undefined, () =>
      readAdminSessionForRequest(request({ ip: "198.51.100.4", cookie }), NOW + 1_000),
    );
    expect(result.ok).toBe(true);
    expect(result.claim?.userId).toBe("admin-1");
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
    expect(withIpBinding("STRICT", () => adminIpBindingMode())).toBe("strict");
    expect(withIpBinding("nonsense", () => adminIpBindingMode())).toBe("observe");
    expect(withIpBinding("", () => adminIpBindingMode())).toBe("observe");
  });

  it("checks the browser BEFORE the address, so the stronger finding wins", () => {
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
    expect(readAdminSessionForRequest(request({ cookie }), NOW + ADMIN_IDLE_TIMEOUT_MS).ok).toBe(false);
    expect(ADMIN_IDLE_TIMEOUT_MS).toBe(15 * 60 * 1000);
    expect(ADMIN_SESSION_TTL_MS).toBe(8 * 60 * 60 * 1000);
  });

  it("is enforced at the gate and at every role middleware, not just declared", () => {
    const gate = routes.slice(
      routes.indexOf("const isAdminMiddleware"),
      routes.indexOf("const requireAdminRole"),
    );
    expect(gate).toContain("authenticateStaffAdmin(req, res)");
    const factory = routes.slice(
      routes.indexOf("const requireAdminRole"),
      routes.indexOf("const isSuperAdminMiddleware"),
    );
    expect(factory).toContain("authenticateStaffAdmin(req, res)");
    expect(routes.match(/= requireAdminRole\(/g) ?? []).toHaveLength(6);
    expect(bridge).toContain("resolveStaffSession(req)");
    expect(bridge).toContain("readStaffSessionForRequest(req)");
  });

  it("clears the cookie when the binding changed, so the console stops retrying it", () => {
    expect(bridge).toContain("clearStaffSessionCookie(res)");
    expect(bridge).toContain("ip_changed");
  });

  it("logs a binding failure as high severity, because it is not an ordinary timeout", () => {
    expect(bridge).toContain("changed mid-session");
    expect(bridge).toContain('severity: bindingChanged ? "high"');
  });

  it("records an allowed address change instead of letting it pass unremarked", () => {
    expect(bridge).toContain("ipDrift");
    expect(bridge).toContain('logSecurityEvent("admin_session_ip_drift"');
  });

  it("does not clear the cookie for a drift, only for a real termination", () => {
    const start = bridge.indexOf("session.cookieClaim.ipDrift");
    expect(start, "drift branch not found").toBeGreaterThan(-1);
    let depth = 0;
    let end = start;
    for (let i = bridge.indexOf("{", start); i < bridge.length; i += 1) {
      if (bridge[i] === "{") depth += 1;
      else if (bridge[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    const driftBlock = bridge.slice(start, end);
    expect(driftBlock).toContain('logSecurityEvent("admin_session_ip_drift"');
    expect(driftBlock).not.toContain("clearStaffSessionCookie");
  });

  it("DOES clear the cookie for a suspended staff account, which is a real termination", () => {
    const suspension = bridge.slice(bridge.indexOf("staffConsoleAccess(account)"));
    expect(suspension.slice(0, 800)).toContain("clearStaffSessionCookie");
    expect(suspension.slice(0, 800)).toContain('logSecurityEvent("admin_forbidden"');
  });

  it("binds at the moment two-factor completes", () => {
    expect(routes).toContain("setAdminSessionCookie(res, req, userId)");
  });
});
