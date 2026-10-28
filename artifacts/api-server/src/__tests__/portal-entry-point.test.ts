import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(__dirname, "..", "..", "..", "..");
const WEB = join(REPO_ROOT, "artifacts", "pulsepay-web");

const dockerfile = readFileSync(join(REPO_ROOT, "Dockerfile"), "utf8");
const awsStack = readFileSync(join(REPO_ROOT, "infra", "lib", "environment-stack.ts"), "utf8");
const viteConfig = readFileSync(join(WEB, "vite.config.ts"), "utf8");
const mainEntry = readFileSync(join(WEB, "src", "main.tsx"), "utf8");
const customerApp = readFileSync(join(WEB, "src", "CustomerApp.tsx"), "utf8");
const adminApp = readFileSync(join(WEB, "src", "AdminApp.tsx"), "utf8");

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*(\/\/|#).*$/gm, "");
}

describe("deployment identity is committed, not configured by hand", () => {
  it("the API image builds the customer app and starts the API", () => {
    const config = stripComments(dockerfile);
    expect(config).toContain("APP_TARGET=customer");
    expect(config).toContain('CMD ["node", "--enable-source-maps", "artifacts/api-server/dist/index.mjs"]');
  });

  it("the admin console build targets the admin app", () => {
    expect(awsStack).toContain("APP_TARGET=admin");
  });

  it("migrations run the prepare step before the service rolls, never finalize", () => {
    expect(awsStack).toContain('"artifacts/api-server/dist/migrate_card_transaction_identity.mjs", "prepare"');
    expect(awsStack).not.toMatch(/migrate_card_transaction_identity\.mjs", "finalize"/);
  });

  it("the two builds pin OPPOSITE targets", () => {
    const customer = stripComments(dockerfile).match(/APP_TARGET=(\w+)/)?.[1];
    const admin = awsStack.match(/APP_TARGET=(\w+)/)?.[1];
    expect(customer).toBe("customer");
    expect(admin).toBe("admin");
  });

  it("no longer references the retired VITE_ADMIN_PORTAL flag", () => {
    expect(stripComments(dockerfile)).not.toContain("VITE_ADMIN_PORTAL");
    expect(awsStack).not.toContain("VITE_ADMIN_PORTAL");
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
