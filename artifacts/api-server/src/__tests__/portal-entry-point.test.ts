import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The customer app and the admin console must not be swappable by configuration.
 *
 * On 16 August 2026 `https://pulsepay.com.ng/` — the customer domain — served the
 * internal "Admin Command Center" login to every visitor, while
 * `https://admin.pulsepay.com.ng/` served the customer marketing page. The two
 * products were exactly transposed.
 *
 * The cause was not a bug in a component. Both products were built from ONE bundle
 * with a runtime flag deciding what `/` rendered, and that flag lived only in each
 * hosting dashboard, where nobody could review it. Two deployments built identical
 * committed configuration and their entire identity rested on a toggle no build step,
 * test or reviewer could see.
 *
 * That design is gone. There are now two entry points, each producing a bundle that
 * does not contain the other application. A deployment cannot be "the wrong product"
 * because it never contained the other one, and the target is pinned in committed
 * build commands rather than a dashboard.
 *
 * These tests guard the configuration. The proof that the artifacts really are
 * disjoint is in `pulsepay-web/src/__tests__/bundle-separation.test.ts`, which builds
 * both and inspects them.
 *
 * See docs/deployments.md and docs/incident-2026-08-16-portal-swap.md.
 */

const REPO_ROOT = join(__dirname, "..", "..", "..", "..");
const WEB = join(REPO_ROOT, "artifacts", "pulsepay-web");

const vercelJson = readFileSync(join(REPO_ROOT, "vercel.json"), "utf8");
const railwayToml = readFileSync(join(REPO_ROOT, "railway.toml"), "utf8");
const viteConfig = readFileSync(join(WEB, "vite.config.ts"), "utf8");
const mainEntry = readFileSync(join(WEB, "src", "main.tsx"), "utf8");
const customerApp = readFileSync(join(WEB, "src", "CustomerApp.tsx"), "utf8");
const adminApp = readFileSync(join(WEB, "src", "AdminApp.tsx"), "utf8");

/** Strip comments so a note *about* a value is never mistaken for the value. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*(\/\/|#).*$/gm, "");
}

describe("vercel.json stays deployable", () => {
  /*
   * Vercel validates vercel.json against a schema and REJECTS unknown top-level
   * properties, which makes a well-meaning `"//"` comment key a deployment failure
   * rather than a no-op. JSON has no comment syntax, so there is nowhere safe for one.
   *
   * This is not hypothetical. Fixing the portal swap, a `"//"` key explaining the
   * pinned target was added here. Railway deployed fine and Vercel failed, so the
   * customer domain was corrected while the admin domain carried on serving the
   * previous, wrong bundle — a half-applied fix, which is worse than none because the
   * surface looks partly repaired.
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
    expect(Object.keys(JSON.parse(vercelJson))).not.toContain("//");
  });

  it("uses only recognised top-level properties", () => {
    const unknown = Object.keys(JSON.parse(vercelJson)).filter(
      (k) => !ALLOWED_TOP_LEVEL.has(k),
    );
    expect(
      unknown,
      `Unknown vercel.json properties will fail the deployment: ${unknown.join(", ")}`,
    ).toEqual([]);
  });
});

describe("deployment identity is committed, not configured by hand", () => {
  it("the Vercel build targets the admin console", () => {
    const config = JSON.parse(vercelJson) as { buildCommand?: string };
    expect(config.buildCommand).toBeTypeOf("string");
    expect(config.buildCommand).toContain("APP_TARGET=admin");
  });

  it("the Railway build targets the customer app and prepares funding identity before startup", () => {
    const config = stripComments(railwayToml);
    expect(config).toContain("APP_TARGET=customer");
    expect(config).toContain(
      'preDeployCommand = "node --enable-source-maps artifacts/api-server/dist/migrate_card_transaction_identity.mjs prepare"',
    );
    expect(config).toContain(
      'startCommand = "node --enable-source-maps artifacts/api-server/dist/index.mjs"',
    );
    expect(config).not.toMatch(/preDeployCommand\s*=.*finalize/);
  });

  /*
   * The whole failure was two deployments agreeing when they must differ. If a future
   * edit sets the same target in both, one domain serves the wrong product again.
   */
  it("the two deployments pin OPPOSITE targets", () => {
    const vercelTarget = stripComments(vercelJson).match(/APP_TARGET=(\w+)/)?.[1];
    const railwayTarget = stripComments(railwayToml).match(/APP_TARGET=(\w+)/)?.[1];

    expect(vercelTarget).toBe("admin");
    expect(railwayTarget).toBe("customer");
    expect(vercelTarget).not.toBe(railwayTarget);
  });

  it("neither deployment leaves the target unset", () => {
    for (const [name, source] of [
      ["vercel.json", vercelJson],
      ["railway.toml", railwayToml],
    ] as const) {
      expect(
        /APP_TARGET=(customer|admin)/.test(stripComments(source)),
        `${name} must pin APP_TARGET explicitly`,
      ).toBe(true);
    }
  });

  /*
   * The old variable must not linger anywhere. A stale VITE_ADMIN_PORTAL would be
   * inert but misleading — the next person would reasonably believe it still selected
   * the product.
   */
  it("no longer references the retired VITE_ADMIN_PORTAL flag", () => {
    expect(stripComments(vercelJson)).not.toContain("VITE_ADMIN_PORTAL");
    expect(stripComments(railwayToml)).not.toContain("VITE_ADMIN_PORTAL");
    expect(stripComments(viteConfig)).not.toContain("VITE_ADMIN_PORTAL");
    expect(stripComments(customerApp)).not.toContain("VITE_ADMIN_PORTAL");
  });
});

describe("an ambiguous build cannot ship", () => {
  /*
   * Before this guard an unset flag silently meant "customer app". That is why the
   * admin deployment — which simply had no variable set — built and shipped the
   * consumer landing page instead of failing.
   */
  it("the build fails when the target is missing or not one of the two", () => {
    expect(viteConfig).toContain("APP_TARGET");
    expect(viteConfig).toMatch(/throw new Error\(/);
    expect(viteConfig).toContain("APP_TARGETS.includes");
  });

  it("the guard applies to builds, so local dev is unaffected", () => {
    expect(viteConfig).toMatch(/argv\.includes\(["']build["']\)/);
  });
});

describe("the two applications are selected by import, not by branching", () => {
  /*
   * The entry resolves ONE module. This is the mechanism that makes the separation a
   * property of the artifact: the other application has no path into the import graph,
   * so Rollup cannot emit it. It does not depend on tree-shaking succeeding.
   */
  it("the entry imports an aliased application root", () => {
    expect(mainEntry).toContain('from "@app-root"');
    /*
     * And imports neither application directly. Comments are stripped first, because
     * the entry explains what the alias resolves to and naming the two applications in
     * prose is not the same as importing them.
     */
    const code = stripComments(mainEntry);
    expect(code).not.toContain("AdminApp");
    expect(code).not.toContain("CustomerApp");
  });

  it("the alias maps each target to exactly one application", () => {
    const config = stripComments(viteConfig);
    expect(config).toContain("src/CustomerApp.tsx");
    expect(config).toContain("src/AdminApp.tsx");
    expect(config).toContain("@admin-headers");
  });

  it("the customer app contains no admin component or route", () => {
    const code = stripComments(customerApp);
    expect(code).not.toContain("AdminLogin");
    expect(code).not.toContain("AdminProtectedRoute");
    expect(code).not.toContain("pages/Admin");
    expect(code).not.toContain('path="/admin');
    expect(code).not.toContain("/api/admin");
  });

  it("the admin app contains no customer wallet route", () => {
    const code = stripComments(adminApp);
    for (const route of ['path="/dashboard"', 'path="/transfer"', 'path="/cards"', 'path="/kyc"']) {
      expect(code, route).not.toContain(route);
    }
    // And none of the customer-only runtime concerns.
    expect(code).not.toContain("PushSubscriber");
    expect(code).not.toContain("AccountLockedModal");
  });

  it("keeps the admin session probe on the configured API base", () => {
    // Hardcoding it meant a preview deployment asked PRODUCTION whether the visitor
    // was an admin, and answered its own guard from another environment's session.
    expect(adminApp).toContain("`${API_BASE}/api/staff/auth/session`");
    expect(adminApp).not.toContain('"https://pulsepay.com.ng/api/admin/session"');
  });

  it("gives each application its own theme storage key", () => {
    // A shared default let the two products overwrite each other's stored preference
    // and put the customer key into the admin bundle.
    expect(customerApp).toContain("CUSTOMER_THEME_KEY");
    expect(adminApp).toContain("ADMIN_THEME_KEY");
  });
});

describe("the retired single-bundle entry is gone", () => {
  it("App.tsx no longer exists", () => {
    /*
     * It was renamed to CustomerApp.tsx. Leaving it behind would mean a stale copy of
     * the combined router — including the admin routes — sitting in the source tree,
     * one careless import away from re-entering the customer graph.
     */
    expect(existsSync(join(WEB, "src", "App.tsx"))).toBe(false);
  });
});
