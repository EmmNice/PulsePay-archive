import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import path from "path";

const configSource = readFileSync(path.resolve(import.meta.dirname, "../../vite.config.ts"), "utf8");

describe("the Cloudflare Pages plugin is admin-only", () => {
  it("emits nothing unless the target is admin", () => {
    expect(configSource).toMatch(/if\s*\(\s*target\s*!==\s*"admin"\s*\)\s*return;/);
  });

  it("is wired into the plugin list with the resolved target", () => {
    expect(configSource).toMatch(/cloudflarePagesPlugin\(appTarget\)/);
  });
});

describe("the header rules cannot pin a browser to a dead deploy", () => {
  it("caches content-hashed assets immutably", () => {
    expect(configSource).toMatch(/\/assets\/\*/);
    expect(configSource).toMatch(/max-age=31536000, immutable/);
  });

  it("never caches index.html or the fixed-name theme-init.js", () => {
    const noStore = "no-cache, no-store, must-revalidate";
    expect(configSource).toContain("/theme-init.js");
    expect(configSource).toContain("/index.html");
    expect(configSource).toContain(noStore);
    const themeInitBlock = configSource.slice(configSource.indexOf('"/theme-init.js"'));
    expect(themeInitBlock).toMatch(/no-cache, no-store/);
  });
});

describe("the admin origin keeps the customer origin's security posture", () => {
  it("ships a script-src 'self' CSP with no unsafe-inline", () => {
    expect(configSource).toContain("script-src 'self'");
    expect(configSource).not.toMatch(/script-src 'self' 'unsafe-inline'/);
  });

  it("permits the cross-origin call to the API", () => {
    expect(configSource).toMatch(/connect-src 'self' https:/);
  });

  it("carries the defensive headers the API server sets at runtime", () => {
    for (const header of [
      "X-Content-Type-Options: nosniff",
      "X-Frame-Options: DENY",
      "Referrer-Policy: strict-origin-when-cross-origin",
      "Strict-Transport-Security:",
      "frame-ancestors 'none'",
    ]) {
      expect(configSource).toContain(header);
    }
  });

  it("leaves the SPA fallback as a 200 rewrite to index.html", () => {
    expect(configSource).toMatch(/\/\*\s+\/index\.html\s+200/);
  });
});
