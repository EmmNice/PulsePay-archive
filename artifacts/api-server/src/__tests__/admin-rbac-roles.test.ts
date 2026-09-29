import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const routes = readFileSync(join(__dirname, "../routes/routes.ts"), "utf8");
const authSchema = readFileSync(
  join(__dirname, "../../../../lib/db/src/schema/models/auth.ts"),
  "utf8",
);
const securityMigration = readFileSync(join(__dirname, "../migrate_security.ts"), "utf8");

const registrations = (() => {
  const out: { verb: string; path: string; line: string }[] = [];
  const re = /app\.(get|post|patch|put|delete)\("(\/api\/admin\/[^"]*)"([^\n]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(routes))) out.push({ verb: m[1], path: m[2], line: m[0] });
  return out;
})();

describe("the compliance role exists end to end", () => {
  it("has a database column, defaulting to false", () => {
    expect(authSchema).toContain('isComplianceAdmin: boolean("is_compliance_admin")');
    const line = authSchema.slice(authSchema.indexOf("isComplianceAdmin: boolean"));
    expect(line.slice(0, line.indexOf("\n"))).toContain("default(false).notNull()");
  });

  it("is added to existing installations by a migration, not only by a schema push", () => {
    expect(securityMigration).toContain(
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS is_compliance_admin boolean NOT NULL DEFAULT false",
    );
  });

  it("can be granted through the RBAC endpoint", () => {
    const at = routes.indexOf('app.patch("/api/admin/users/:userId/rbac"');
    expect(at).toBeGreaterThan(-1);
    const body = routes.slice(at, routes.indexOf("\n  });", at));
    expect(body).toContain('if (typeof isComplianceAdmin === "boolean") updates.isComplianceAdmin = isComplianceAdmin;');
    expect(routes.slice(at, routes.indexOf("\n", at))).toContain("isSuperAdminMiddleware");
    expect(body).toContain("Cannot modify super-admin RBAC flags.");
  });

  it("appears in the audit trail's role field", () => {
    const at = routes.indexOf("const adminRoleOf");
    const body = routes.slice(at, routes.indexOf("\n\n", at));
    expect(body).toContain('user?.isComplianceAdmin ? "COMPLIANCE"');
  });

  it("cannot be deleted in bulk, because nothing can", () => {
    expect(routes).not.toContain('app.delete("/api/admin/users/bulk-delete"');
    expect(routes).not.toContain("deleteAllNonAdmin &&");
  });
});

describe("KYC, AML and fraud review sit behind the compliance role", () => {
  const complianceRoutes = registrations.filter((r) =>
    /^\/api\/admin\/(compliance|business|fraud)\b/.test(r.path),
  );

  it("finds the compliance surface", () => {
    expect(complianceRoutes.length).toBeGreaterThanOrEqual(16);
  });

  for (const r of complianceRoutes) {
    it(`${r.verb.toUpperCase()} ${r.path} requires the compliance role`, () => {
      expect(r.line).toContain("isComplianceAdminMiddleware");
      expect(r.line).toContain("isAdminMiddleware");
    });
  }
});

describe("money movement requires the finance role", () => {
  const MONEY = /(refund|transfer|balance|payout|reversal|reverse|settle|referrals\/)/i;
  const moneyRoutes = registrations.filter(
    (r) => r.verb !== "get" && MONEY.test(r.path),
  );

  it("finds the money surface", () => {
    expect(moneyRoutes.length).toBeGreaterThanOrEqual(8);
  });

  /*
   * No exemptions. Every money route carries the finance role.
   *
   * There used to be one: the balance-adjustment PATCH, guarded only by `isAdminMiddleware`, because
   * dual control on it had been made unusable. It now carries the role like everything else and no
   * longer moves money at all — it points at the four-eyes approval workflow. The exemption branch that
   * used to live here has been removed rather than left with an empty set behind it, because a branch
   * that can no longer run is a branch the next reader has to prove is dead.
   */
  for (const r of moneyRoutes) {
    it(`${r.verb.toUpperCase()} ${r.path} requires the finance role`, () => {
      expect(r.line).toContain("isFinanceAdminMiddleware");
    });
  }

  it("marking a transaction settled or failed is money movement too", () => {
    const r = registrations.find(
      (x) => x.path === "/api/admin/transactions/:txId/status" && x.verb === "patch",
    );
    expect(r, "route not found").toBeTruthy();
    expect(r!.line).toContain("isFinanceAdminMiddleware");
  });
});

describe("the support role grants nothing that leaks raw customer data", () => {
  const supportGated = registrations.filter((r) => r.line.includes("isSupportAdminMiddleware"));

  it("does not appear on any money-moving route", () => {
    const offenders = supportGated.filter(
      (r) => r.verb !== "get" && /(refund|balance|payout|reversal|reverse|settle)/i.test(r.path),
    );
    expect(offenders.map((o) => `${o.verb} ${o.path}`)).toEqual([]);
  });

  it("does not appear on the raw contact reveal", () => {
    const reveal = registrations.find((r) => r.path.endsWith("/reveal-contact"));
    expect(reveal, "reveal route not found").toBeTruthy();
    expect(reveal!.line).not.toContain("isSupportAdminMiddleware");
  });
});
