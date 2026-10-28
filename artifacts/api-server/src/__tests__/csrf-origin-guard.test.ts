import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import path from "path";

import { decideCsrf, type CsrfRequestFacts } from "../csrfOriginGuard";

const ALLOWED = new Set(["https://pulsepay.com.ng", "https://staff.pulsepay.com.ng"]);
const isAllowed = (o: string) => ALLOWED.has(o);

function facts(over: Partial<CsrfRequestFacts>): CsrfRequestFacts {
  return {
    method: "POST",
    path: "/api/cards/12/freeze",
    host: "pulsepay.com.ng",
    hasAuthorization: false,
    ...over,
  };
}

describe("CSRF origin guard", () => {
  it("refuses a cookie POST from an untrusted site", () => {
    expect(decideCsrf(facts({ origin: "https://evil.example" }), isAllowed)).toEqual({
      allow: false,
      claimedOrigin: "https://evil.example",
    });
  });

  it("refuses Origin: null", () => {
    expect(decideCsrf(facts({ origin: "null" }), isAllowed).allow).toBe(false);
  });

  it("falls back to Referer when Origin is missing", () => {
    expect(decideCsrf(facts({ referer: "https://evil.example/page?x=1" }), isAllowed).allow).toBe(false);
    expect(decideCsrf(facts({ referer: "https://pulsepay.com.ng/cards" }), isAllowed).allow).toBe(true);
  });

  it("treats an unparseable Referer as untrusted", () => {
    expect(decideCsrf(facts({ referer: "not a url" }), isAllowed).allow).toBe(false);
  });

  it("allows the customer app and the admin console", () => {
    expect(decideCsrf(facts({ origin: "https://pulsepay.com.ng" }), isAllowed).allow).toBe(true);
    expect(decideCsrf(facts({ origin: "https://staff.pulsepay.com.ng" }), isAllowed).allow).toBe(true);
  });

  it("allows the server's own host even when it is not in the allowlist", () => {
    const f = facts({ origin: "https://pulsepay-production.up.railway.app", host: "pulsepay-production.up.railway.app" });
    expect(decideCsrf(f, isAllowed).allow).toBe(true);
  });

  it("allows requests with neither Origin nor Referer (native app, providers, one-click unsubscribe)", () => {
    expect(decideCsrf(facts({}), isAllowed).allow).toBe(true);
    expect(decideCsrf(facts({ path: "/api/email/unsubscribe/tok" }), isAllowed).allow).toBe(true);
  });

  it("does not apply to safe methods, non-API paths, webhooks, or bearer requests", () => {
    const evil = { origin: "https://evil.example" };
    expect(decideCsrf(facts({ ...evil, method: "GET" }), isAllowed).allow).toBe(true);
    expect(decideCsrf(facts({ ...evil, method: "OPTIONS" }), isAllowed).allow).toBe(true);
    expect(decideCsrf(facts({ ...evil, path: "/login" }), isAllowed).allow).toBe(true);
    expect(decideCsrf(facts({ ...evil, path: "/api/webhooks/swerv" }), isAllowed).allow).toBe(true);
    expect(decideCsrf(facts({ ...evil, hasAuthorization: true }), isAllowed).allow).toBe(true);
  });

  it("covers PUT, PATCH and DELETE as well as POST", () => {
    for (const method of ["PUT", "PATCH", "DELETE", "patch"]) {
      expect(decideCsrf(facts({ method, origin: "https://evil.example" }), isAllowed).allow).toBe(false);
    }
  });

  it("is mounted in app.ts with the CORS allowlist, before the body parsers", () => {
    const appSrc = readFileSync(path.resolve(__dirname, "../app.ts"), "utf8");
    const guard = appSrc.indexOf("app.use(csrfOriginGuard(isAllowedOrigin))");
    const firstParser = appSrc.indexOf("express.json(");
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(firstParser);
  });
});
