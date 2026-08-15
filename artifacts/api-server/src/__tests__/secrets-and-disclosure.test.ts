/**
 * Things that leaked a credential, a customer's identity documents, or the
 * platform's configuration.
 *
 * 1. The admin 2FA one-time code was written to stdout, next to the admin's email
 *    address, on the path taken when the email provider is unconfigured or
 *    failing — and the `console.log` ran BEFORE the production guard below it. Log
 *    access is a far wider circle than admin access and is not an authentication
 *    boundary, so this reduced admin 2FA to "read the logs" on exactly the
 *    deployment state where it mattered.
 *
 * 2. Content-Security-Policy was built from a RAW `process.env.NODE_ENV`
 *    comparison while the HSTS header three lines away used the normalised
 *    `isProductionEnv`. The live deployment has run with NODE_ENV set to
 *    "production " — with a trailing space — and under that value the two
 *    disagreed: HSTS was sent while the CSP took the development branch and
 *    shipped `'unsafe-inline' 'unsafe-eval'`. The strongest XSS mitigation in the
 *    app, switched off in production by one whitespace character.
 *
 * 3. `sendSms` logged `message.slice(0, 50)`. The OTP template's prefix is 35
 *    characters, so that slice contained the whole six-digit code, printed beside
 *    the phone number it was issued to — on the branch taken whenever Termii is
 *    unconfigured, which is the state this deployment has been in. The success
 *    path logged 40 characters, i.e. five of the six digits, for every customer.
 *
 * 4. `POST /api/kyc` returned `e.message` from a 9PSB/Allawee identity call.
 *    Rejected identity calls echo the request back, so this handed the customer
 *    their own BVN, date of birth, name and phone number back over HTTP — the one
 *    route where all four are present at once.
 *
 * 5. `/api/diag/allawee`, `/api/diag/psb` and `/api/diag/kyc-provider` were
 *    unauthenticated. They reported which integrations were live, which were
 *    credentialed but broken, the provider's own error text verbatim, and (for
 *    9PSB) the presence of each individual environment variable. Each request also
 *    made PulsePay authenticate against a provider, so they were outbound-request
 *    amplifiers for anonymous callers.
 *
 * 6. `GET /health` returned the raw database error to anyone. A Postgres
 *    connection failure names the host, port, database and TLS mode.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..");

// The `/*` must start a line — routes.ts has a line comment containing the route
// pattern "/api/admin/invites/*", and treating that as a comment opener eats 130
// lines of real code.
const read = (rel: string) =>
  fs
    .readFileSync(path.join(SRC, rel), "utf8")
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

const routes = read("routes/routes.ts");
const sms = read("sms.ts");
const security = read("security.ts");

describe("the admin one-time code never reaches a log", () => {
  it("does not print the code anywhere", () => {
    expect(routes).not.toContain("[ADMIN 2FA DEV] OTP for");
    expect(routes).not.toMatch(/console\.\w+\([^)]*\$\{code\}/);
  });

  it("still refuses to proceed in production when it cannot email", () => {
    const at = routes.indexOf('app.post("/api/admin/otp/send"');
    const body = routes.slice(at, routes.indexOf("\n  });", at));
    expect(body).toContain("if (isProductionEnv)");
    expect(body).toContain("res.status(503)");
  });

  it("still hands a developer the code in the response outside production", () => {
    expect(routes).toContain("dev_code: code");
  });
});

describe("the production CSP is actually the production CSP", () => {
  it("no longer compares NODE_ENV by hand", () => {
    const at = security.indexOf("function buildCsp");
    const body = security.slice(at, security.indexOf("\n}", at));
    expect(body).not.toContain('process.env.NODE_ENV');
    expect(body).toContain("const isDev = !isProductionEnv;");
  });

  it("agrees with the HSTS header about what production means", () => {
    // These two used different definitions, which is how they came to disagree.
    const cspUsesShared = security.includes("const isDev = !isProductionEnv;");
    const hstsUsesShared = security.includes("if (isProductionEnv) {");
    expect(cspUsesShared && hstsUsesShared).toBe(true);
  });

  it("keeps unsafe-inline and unsafe-eval on the development branch only", () => {
    const at = security.indexOf("function buildCsp");
    const body = security.slice(at, security.indexOf("\n}", at));
    expect(body).toContain("isDev");
    expect(body).toContain("'unsafe-eval'");
    // and the non-dev branch is the bare one
    expect(body).toMatch(/isDev[\s\S]*?"'self'"/);
  });

  it("has no raw NODE_ENV comparison left in the file", () => {
    // The same untrimmed comparison also disabled adminPortalKeyGuard — the whole
    // admin-portal-key layer was off in production while reading as on.
    expect(security).not.toMatch(/process\.env\.NODE_ENV\s*[!=]==/);
  });

  it("no longer ships an admin portal key guard that never ran", () => {
    /*
     * adminPortalKeyGuard is DELETED. It was imported in app.ts and never mounted, so
     * the X-Admin-Key header the client shipped from VITE_ADMIN_KEY — inside a public
     * JavaScript bundle — was checked by nothing, while /api/diag/readiness counted it
     * as configured. A control nobody runs is worse than a known gap, because it gets
     * counted as protection.
     *
     * Its replacements both execute: adminHostGuard (admin-isolation.ts), and the
     * pulse_admin_session cookie that every admin route requires.
     */
    expect(security).not.toContain("export function adminPortalKeyGuard");
    expect(read("app.ts")).not.toContain("adminPortalKeyGuard");
    // And the client no longer ships a "secret" in its bundle. Comments stripped,
    // so the explanation naming the removed variable does not match.
    const web = fs
      .readFileSync(path.resolve(__dirname, "../../../pulsepay-web/src/pages/AdminLogin.tsx"), "utf8")
      .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
      .replace(/^[ \t]*\/\/.*$/gm, "");
    expect(web).not.toContain("env?.VITE_ADMIN_KEY");
    expect(web).not.toContain('headers["X-Admin-Key"]');
  });
});

describe("no part of an SMS body reaches a log", () => {
  it("does not slice the message into a log line", () => {
    expect(sms).not.toContain("message.slice(0, 50)");
    expect(sms).not.toContain("message.slice(0, 40)");
  });

  it("logs a length and a masked number instead", () => {
    expect(sms).toContain("maskPhoneForLog(phone)");
    expect(sms).toContain("maskPhoneForLog(normalized)");
    expect(sms).toContain("${message.length} chars");
  });

  it("masks enough of the number to be useless as a list", async () => {
    const { default: _ } = { default: null };
    // The helper is module-private, so assert on its definition.
    expect(sms).toContain('return `${digits.slice(0, 3)}•••${digits.slice(-3)}`;');
    expect(sms).toContain('if (digits.length < 6) return "•••";');
  });

  it("checks the HTTP status as well as the body before reporting success", () => {
    // A non-2xx Termii response whose body happened to carry a message_id was
    // reported as delivered, and sendVerificationCode believes this return value.
    expect(sms).toContain("if (res.ok && (data.code === \"ok\" || data.message_id))");
  });
});

describe("KYC failures do not echo identity documents back", () => {
  it("returns a fixed message from the Tier 1 route", () => {
    const at = routes.indexOf('res.status(500).json({ message: "Verification failed. Please try again or contact support." })');
    expect(at).toBeGreaterThan(-1);
    expect(routes).not.toContain('res.status(500).json({ message: e.message || "Verification failed" })');
  });

  it("returns a fixed message from the address route", () => {
    expect(routes).not.toContain('res.status(500).json({ message: e.message || "Address verification failed" })');
  });

  it("scrubs the provider message on the pre-registration log too", () => {
    expect(routes).toContain('scrubProviderMessage(String(err?.message ?? ""))');
  });
});

describe("provider diagnostics are admin-only", () => {
  for (const route of ["/api/diag/allawee", "/api/diag/psb", "/api/diag/kyc-provider"]) {
    it(`${route} requires an admin`, () => {
      const decl = routes.split("\n").find((l) => l.includes(`app.get("${route}"`));
      expect(decl, `${route} not registered`).toBeTruthy();
      expect(decl).toContain("isAuthenticated");
      expect(decl).toContain("isAdminMiddleware");
    });
  }

  it("leaves /api/diag/readiness public, which is deliberate", () => {
    // Booleans only, and it excludes every security-sensitive switch by design.
    const decl = routes.split("\n").find((l) => l.includes('app.get("/api/diag/readiness"'));
    expect(decl).toBeTruthy();
    expect(decl).not.toContain("isAdminMiddleware");
  });

  it("registers them after the admin middleware exists", () => {
    // They are `const` arrow functions; referencing one before its declaration is
    // a temporal-dead-zone error thrown at route-registration time, i.e. at boot.
    const middlewareAt = routes.indexOf("const isAdminMiddleware");
    for (const route of ["/api/diag/allawee", "/api/diag/psb", "/api/diag/kyc-provider"]) {
      expect(routes.indexOf(`app.get("${route}"`), route).toBeGreaterThan(middlewareAt);
    }
  });
});

describe("the health check does not describe the database", () => {
  it("returns a status and nothing else on failure", () => {
    const at = routes.indexOf('app.get("/health"');
    const body = routes.slice(at, routes.indexOf("\n  });", at));
    expect(body).not.toContain("error: e.message");
    expect(body).toContain('res.status(503).json({ status: "degraded" })');
    expect(body).toContain("console.error");
  });
});
