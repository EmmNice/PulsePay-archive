import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/*
 * RBAC, asserted against the route table rather than a diagram.
 *
 * Least privilege is a property of which middleware sits on which registration line,
 * and that is a fact about the source. These tests read it. The alternative — booting
 * Express and driving each of 150 routes with five different role fixtures — would
 * assert the same thing at a hundred times the runtime, and would still miss the route
 * added next week, which is the only failure mode that matters here.
 */

const routes = readFileSync(join(__dirname, "../routes/routes.ts"), "utf8");
const authSchema = readFileSync(
  join(__dirname, "../../../../lib/db/src/schema/models/auth.ts"),
  "utf8",
);
const securityMigration = readFileSync(join(__dirname, "../migrate_security.ts"), "utf8");

/** Every `app.<verb>("/api/admin/...", ...)` registration, one entry per route. */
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
    // A role granted by default is not a role.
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
    // Only a super-admin may hand out roles, and nobody may edit a super-admin's.
    expect(routes.slice(at, routes.indexOf("\n", at))).toContain("isSuperAdminMiddleware");
    expect(body).toContain("Cannot modify super-admin RBAC flags.");
  });

  it("appears in the audit trail's role field", () => {
    const at = routes.indexOf("const adminRoleOf");
    const body = routes.slice(at, routes.indexOf("\n\n", at));
    expect(body).toContain('user?.isComplianceAdmin ? "COMPLIANCE"');
  });

  it("cannot be deleted in bulk, because nothing can", () => {
    /*
     * This used to assert that the bulk purge's guard enumerated every privileged role, on the
     * grounds that a role missing from the list would be a deletable admin.
     *
     * The purge is gone. `DELETE /api/admin/users/bulk-delete` accepted
     * `deleteAllNonAdmin: true` and hard-deleted every customer with their wallets,
     * transactions and cards; the console called it from a button. Removing the button alone
     * would have left the route reachable by anybody with an admin session, so the route went
     * too — see the note where it used to be, and `accountLifecycle.ts` for the process erasure
     * actually goes through.
     *
     * So the assertion inverts: the protection is no longer "the guard lists my role", it is
     * "there is no route that takes all of them as an argument". That is the stronger property
     * and it cannot rot the way an enumeration can.
     */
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
      // Still behind the full admin gate: the role middleware is an addition to
      // two-factor, never a replacement for it.
      expect(r.line).toContain("isAdminMiddleware");
    });
  }
});

describe("money movement requires the finance role", () => {
  /*
   * "Support staff must never have the ability to trigger money-moving API calls."
   * Matching on path shape rather than a hand-kept list is deliberate: a new
   * /api/admin/…/refund route fails this test on the day it is written.
   */
  const MONEY = /(refund|transfer|balance|payout|reversal|reverse|settle|referrals\/)/i;
  const moneyRoutes = registrations.filter(
    (r) => r.verb !== "get" && MONEY.test(r.path),
  );

  it("finds the money surface", () => {
    expect(moneyRoutes.length).toBeGreaterThanOrEqual(8);
  });

  /**
   * Exempt for launch, deliberately, and only this one.
   *
   * `PATCH /api/admin/users/:userId/balance` lost its finance-role gate at the product owner's
   * explicit instruction — twice — because the restriction was unusable rather than strict. Neither
   * admin account holds `is_finance_admin` or `is_super_admin`, and every admin gate answers a
   * uniform 404 by policy, so the console showed "Error / Not found" for a route that exists on a
   * customer that exists. Dual control then needed a SECOND finance-role admin to approve, which no
   * account could be, so there was no path through it from the UI at all.
   *
   * An allowlist rather than a deleted assertion: the rule still holds for every other money route,
   * the hole is named here, and the test below refuses to let it be a quiet one.
   */
  const PRE_LAUNCH_FINANCE_ROLE_EXEMPT = new Set(["patch /api/admin/users/:userId/balance"]);

  for (const r of moneyRoutes) {
    const key = `${r.verb} ${r.path}`;
    if (PRE_LAUNCH_FINANCE_ROLE_EXEMPT.has(key)) {
      it(`${r.verb.toUpperCase()} ${r.path} is exempt for launch, and says so where it matters`, () => {
        // Still admin-only, still behind admin 2FA and the IP allowlist.
        expect(r.line).toContain("isAdminMiddleware");
        // The removal is explained at the route, points at what restores it, and is on the checklist.
        const at = routes.indexOf(r.line);
        const preamble = routes.slice(Math.max(0, at - 2400), at);
        expect(preamble).toMatch(/PRE-LAUNCH/);
        expect(preamble).toMatch(/RESTORE BEFORE GO-LIVE/);
        const checklist = readFileSync(
          join(__dirname, "../../../../.kiro/steering/go-live-checklist.md"),
          "utf8",
        );
        expect(checklist).toContain("PATCH /api/admin/users/:userId/balance");
        expect(checklist).toContain("isFinanceAdminMiddleware");
      });
      continue;
    }

    it(`${r.verb.toUpperCase()} ${r.path} requires the finance role`, () => {
      expect(r.line).toContain("isFinanceAdminMiddleware");
    });
  }

  it("marking a transaction settled or failed is money movement too", () => {
    // This one carried only isAdminMiddleware: any admin could flip a transaction to
    // COMPLETED, which is what the customer's balance and our reconciliation believe.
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
