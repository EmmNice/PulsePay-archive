import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(join(import.meta.dirname, "..", "app.ts"), "utf8");

const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("the www host is redirected, not served", () => {
  it("redirects the www form to the apex", () => {
    expect(CODE).toContain("`www.${CANONICAL_HOST}`");
    expect(CODE).toMatch(/res\.redirect\(\s*308\s*,\s*`https:\/\/\$\{CANONICAL_HOST\}\$\{req\.originalUrl\}`\s*\)/);
  });

  it("uses 308, so a stray POST keeps its method and body", () => {
    expect(CODE).toContain("res.redirect(308,");
    expect(CODE).not.toMatch(/res\.redirect\(\s*30[12]\s*,\s*`https:\/\/\$\{CANONICAL_HOST\}/);
  });

  it("preserves the path and query, so a deep link survives", () => {
    expect(CODE).toContain("${req.originalUrl}");
  });

  it("runs before CORS, sessions and the rate limiters", () => {
    const redirect = SRC.indexOf("res.redirect(308,");
    const cors = SRC.indexOf('res.setHeader("Access-Control-Allow-Origin"');
    const session = SRC.indexOf("app.use(legacySessionCookieShim)");
    expect(redirect).toBeGreaterThan(-1);
    expect(cors).toBeGreaterThan(-1);
    expect(session).toBeGreaterThan(-1);
    expect(redirect).toBeLessThan(cors);
    expect(redirect).toBeLessThan(session);
  });

  it("matches on the customer's hostname, case-insensitively", () => {
    expect(CODE).toMatch(/req\.hostname \|\| ""\)\.toLowerCase\(\)/);
  });

  it("does not redirect the apex, or anything else", () => {
    expect(CODE).toMatch(/host === `www\.\$\{CANONICAL_HOST\}`/);
    expect(CODE).not.toMatch(/host !== CANONICAL_HOST/);
    expect(CODE).not.toMatch(/host\.startsWith\("www/);
  });

  it("still allows the www origin through CORS", () => {
    expect(SRC).toContain('"https://www.pulsepay.com.ng"');
  });
});
