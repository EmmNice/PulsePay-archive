import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(__dirname, "..", "..", "..", "..");
const WEB = join(REPO_ROOT, "artifacts", "pulsepay-web");

const vercelJson = readFileSync(join(REPO_ROOT, "vercel.json"), "utf8");
const railwayToml = readFileSync(join(REPO_ROOT, "railway.toml"), "utf8");
const viteConfig = readFileSync(join(WEB, "vite.config.ts"), "utf8");
const mainEntry = readFileSync(join(WEB, "src", "main.tsx"), "utf8");
const customerApp = readFileSync(join(WEB, "src", "CustomerApp.tsx"), "utf8");
const adminApp = readFileSync(join(WEB, "src", "AdminApp.tsx"), "utf8");

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*(\/\/|#).*$/gm, "");
}

describe("vercel.json stays deployable", () => {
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

  it("no longer references the retired VITE_ADMIN_PORTAL flag", () => {
    expect(stripComments(vercelJson)).not.toContain("VITE_ADMIN_PORTAL");
    expect(stripComments(railwayToml)).not.toContain("VITE_ADMIN_PORTAL");
    expect(stripComments(viteConfig)).not.toContain("VITE_ADMIN_PORTAL");
    expect(stripComments(customerApp)).not.toContain("VITE_ADMIN_PORTAL");
  });
});

describe("an ambiguous build cannot ship", () => {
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
  it("the entry imports an aliased application root", () => {
    expect(mainEntry).toContain('from "@app-root"');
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
    expect(code).not.toContain("PushSubscriber");
    expect(code).not.toContain("AccountLockedModal");
  });

  it("keeps the admin session probe on the configured API base", () => {
    expect(adminApp).toContain("`${API_BASE}/api/staff/auth/session`");
    expect(adminApp).not.toContain('"https://pulsepay.com.ng/api/admin/session"');
  });

  it("gives each application its own theme storage key", () => {
    expect(customerApp).toContain("CUSTOMER_THEME_KEY");
    expect(adminApp).toContain("ADMIN_THEME_KEY");
  });
});

describe("the retired single-bundle entry is gone", () => {
  it("App.tsx no longer exists", () => {
    expect(existsSync(join(WEB, "src", "App.tsx"))).toBe(false);
  });
});
