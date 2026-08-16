import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The customer and admin entry points must not be transposable by configuration
 * nobody can review.
 *
 * On 16 August 2026 `https://pulsepay.com.ng/` — the customer domain — served the
 * internal "Admin Command Center" login to every visitor, while
 * `https://admin.pulsepay.com.ng/` served the customer marketing page. The two
 * products were exactly swapped.
 *
 * The cause was not code. `IS_ADMIN_PORTAL_BUILD` reads `VITE_ADMIN_PORTAL` at build
 * time, and that variable existed nowhere in version control — it was set by hand in
 * each hosting dashboard, and had been set on the customer project and omitted on the
 * admin one. Two deployments built from identical committed configuration, and their
 * entire customer-versus-admin identity rested on a toggle that no build step, test or
 * code review could see.
 *
 * These tests assert the configuration is now in the repository and unambiguous.
 * They deliberately read the deploy manifests as text: the point is that the values
 * are committed and reviewable, which is exactly what was missing.
 *
 * See docs/incident-2026-08-16-portal-swap.md.
 */

const REPO_ROOT = join(__dirname, "..", "..", "..", "..");

const vercelJson = readFileSync(join(REPO_ROOT, "vercel.json"), "utf8");
const railwayToml = readFileSync(join(REPO_ROOT, "railway.toml"), "utf8");
const viteConfig = readFileSync(
  join(REPO_ROOT, "artifacts", "pulsepay-web", "vite.config.ts"),
  "utf8",
);
const appTsx = readFileSync(
  join(REPO_ROOT, "artifacts", "pulsepay-web", "src", "App.tsx"),
  "utf8",
);

/** Strip comments so a note *about* a value is never mistaken for the value. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*(\/\/|#).*$/gm, "");
}

describe("vercel.json stays deployable", () => {
  /*
   * Vercel validates vercel.json against a schema and REJECTS unknown top-level
   * properties, which makes a well-meaning `"//"` comment key a deployment failure
   * rather than a no-op. JSON has no comment syntax, so there is nowhere safe to put
   * one.
   *
   * This is not hypothetical. Fixing the portal swap, a `"//"` key explaining the
   * pinned flag was added to this file. Railway deployed fine and Vercel failed, so
   * the customer domain was corrected while the admin domain carried on serving the
   * previous, wrong bundle — a half-applied fix, which is worse than none because
   * the surface looks partly repaired.
   *
   * Explanation for the Vercel config belongs in docs/deployments.md.
   */
  const ALLOWED_TOP_LEVEL = new Set([
    "$schema",
    "framework",
    "installCommand",
    "buildCommand",
    "devCommand",
    "outputDirectory",
    "ignoreCommand",
    "rewrites",
    "redirects",
    "headers",
    "cleanUrls",
    "trailingSlash",
    "regions",
    "functions",
    "crons",
    "github",
    "public",
  ]);

  it("is valid JSON", () => {
    expect(() => JSON.parse(vercelJson)).not.toThrow();
  });

  it("has no comment-style keys, which Vercel rejects outright", () => {
    const config = JSON.parse(vercelJson) as Record<string, unknown>;
    expect(Object.keys(config)).not.toContain("//");
  });

  it("uses only recognised top-level properties", () => {
    const config = JSON.parse(vercelJson) as Record<string, unknown>;
    const unknown = Object.keys(config).filter((k) => !ALLOWED_TOP_LEVEL.has(k));
    expect(
      unknown,
      `Unknown vercel.json properties will fail the deployment: ${unknown.join(", ")}`,
    ).toEqual([]);
  });
});

describe("deployment identity is committed, not configured by hand", () => {
  it("the Vercel build pins the admin portal flag on", () => {
    // Vercel serves admin.pulsepay.com.ng.
    const config = JSON.parse(vercelJson) as { buildCommand?: string };
    expect(config.buildCommand).toBeTypeOf("string");
    expect(config.buildCommand).toContain("VITE_ADMIN_PORTAL=true");
  });

  it("the Railway build pins the admin portal flag off", () => {
    // Railway serves pulsepay.com.ng, the customer app.
    const build = stripComments(railwayToml);
    expect(build).toContain("VITE_ADMIN_PORTAL=false");
  });

  /*
   * The whole failure was the two deployments agreeing when they must differ. If a
   * future edit sets the same value in both, the products are either both admin or
   * both consumer, and one domain is serving the wrong thing again.
   */
  it("the two deployments pin OPPOSITE values", () => {
    const vercelWantsAdmin = stripComments(vercelJson).includes(
      "VITE_ADMIN_PORTAL=true",
    );
    const railwayWantsAdmin = stripComments(railwayToml).includes(
      "VITE_ADMIN_PORTAL=true",
    );

    expect(vercelWantsAdmin).toBe(true);
    expect(railwayWantsAdmin).toBe(false);
    expect(vercelWantsAdmin).not.toBe(railwayWantsAdmin);
  });

  it("neither deployment leaves the flag unset", () => {
    for (const [name, source] of [
      ["vercel.json", vercelJson],
      ["railway.toml", railwayToml],
    ] as const) {
      expect(
        /VITE_ADMIN_PORTAL=(true|false)/.test(stripComments(source)),
        `${name} must pin VITE_ADMIN_PORTAL explicitly`,
      ).toBe(true);
    }
  });
});

describe("an ambiguous build cannot ship", () => {
  /*
   * Before this guard, an unset flag silently meant "customer app". That is why the
   * admin deployment — which simply had no variable set — built and shipped the
   * consumer landing page instead of failing.
   */
  it("the build fails when the flag is missing or not a boolean", () => {
    expect(viteConfig).toContain("VITE_ADMIN_PORTAL");
    expect(viteConfig).toMatch(/throw new Error\(/);
    // The check must reject anything that is not exactly one of the two values.
    expect(viteConfig).toContain('!== "true"');
    expect(viteConfig).toContain('!== "false"');
  });

  it("the guard applies to builds, so local dev is unaffected", () => {
    expect(viteConfig).toMatch(/argv\.includes\(["']build["']\)/);
  });
});

describe("the flag decides the landing route and nothing about hosts", () => {
  it("the portal decision is an explicit build flag", () => {
    expect(appTsx).toContain('import.meta.env.VITE_ADMIN_PORTAL === "true"');
  });

  /*
   * The predecessor of this flag sniffed the hostname:
   *   hostname.endsWith(".vercel.app") || hostname === "admin.pulsepay.com.ng" || ...
   * which made behaviour depend on where a bundle happened to be hosted, matched
   * every Vercel preview deployment, and sent anonymous visitors to the admin login.
   * It must not come back.
   */
  it("does not decide the portal by sniffing the hostname", () => {
    const code = stripComments(appTsx);
    expect(code).not.toContain("_isAdminHost");
    expect(code).not.toContain('endsWith(".vercel.app")');
    expect(code).not.toContain('hostname === "admin.pulsepay.com.ng"');
  });

  it("only the root route is conditional on the flag", () => {
    /*
     * Every other route must resolve identically on both products. If the flag
     * starts gating more routes, the two bundles diverge in ways the reasoning in
     * this file no longer covers — and the blast radius of getting the flag wrong
     * grows from one route to many.
     *
     * Two occurrences expected: the `const` declaration, and the single use of it
     * in the `/` route.
     */
    const occurrences = stripComments(appTsx).match(/IS_ADMIN_PORTAL_BUILD/g) ?? [];
    expect(occurrences.length).toBe(2);
    expect(stripComments(appTsx)).toMatch(
      /path="\/"\s+component=\{IS_ADMIN_PORTAL_BUILD \? AdminLogin : Home\}/,
    );
  });
});
