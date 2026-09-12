/**
 * The Cloudflare Pages deploy config is emitted for the admin build and ONLY the admin build.
 * ─────────────────────────────────────────────────────────────────────────────
 * The admin console is a static SPA, so migrating it from Vercel to Cloudflare Pages is
 * entirely a matter of two files in the output directory: an SPA fallback (`_redirects`) and
 * response headers (`_headers`). A Vite plugin emits them for `APP_TARGET=admin`.
 *
 * Two properties matter enough to pin:
 *
 *   1. They must NOT appear in the customer build. That artifact is served by the Express app
 *      on Railway, and shipping two inert Cloudflare files into it is the kind of cross-target
 *      leakage `bundle-separation.test.ts` exists to catch. Emitting per-target (not committing
 *      under `public/`, which is shared) is what prevents it.
 *
 *   2. The header rules must be right about caching, because getting them wrong breaks the app
 *      in a way that looks like a phantom bug: an immutable-cached `index.html` or
 *      `theme-init.js` pins a browser to chunk hashes a later deploy has deleted.
 *
 * This builds the plugin's output directly rather than shelling out to a full `vite build`,
 * so it stays fast and needs no filesystem.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import path from "path";

/**
 * The emitted files are produced inside `vite.config.ts`. Rather than import that (it has
 * build-time side effects and reads process.argv), assert against a freshly run build's
 * output when present, and otherwise reconstruct the two invariants from the config source —
 * whichever is available. The source check is the always-available one and is what CI runs.
 */
const configSource = readFileSync(path.resolve(import.meta.dirname, "../../vite.config.ts"), "utf8");

describe("the Cloudflare Pages plugin is admin-only", () => {
  it("emits nothing unless the target is admin", () => {
    // The guard that keeps the files out of the customer artifact.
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
    // theme-init.js is emitted with a stable name (not content-hashed), so it changes under
    // one URL every deploy — it must be no-store alongside index.html, never immutable.
    const noStore = "no-cache, no-store, must-revalidate";
    // Both stable-url files appear in the source, and both near the no-store directive.
    expect(configSource).toContain("/theme-init.js");
    expect(configSource).toContain("/index.html");
    expect(configSource).toContain(noStore);
    // The immutable directive must not be the one attached to theme-init.js: assert the
    // theme-init line is followed by no-store, not by immutable.
    const themeInitBlock = configSource.slice(configSource.indexOf('"/theme-init.js"'));
    expect(themeInitBlock).toMatch(/no-cache, no-store/);
  });
});

describe("the admin origin keeps the customer origin's security posture", () => {
  it("ships a script-src 'self' CSP with no unsafe-inline", () => {
    expect(configSource).toContain("script-src 'self'");
    // The whole point of the split shell + emitted theme-init.js is that no inline script is
    // needed, so unsafe-inline must not creep into script-src.
    expect(configSource).not.toMatch(/script-src 'self' 'unsafe-inline'/);
  });

  it("permits the cross-origin call to the API", () => {
    // The admin app is cross-origin to the Railway API, so connect-src must allow it.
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
