import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { ROLE_PERMISSIONS, hasPermission, type AdminPermission } from "../adminPermissions";

const routes = fs.readFileSync(path.resolve(__dirname, "..", "routes", "routes.ts"), "utf8");

// Sensitive admin routes that must check a specific permission, not just "is a signed-in staff member".
const GATED: Array<[string, string]> = [
  ['/api/admin/users', "customers.read"],
  ['/api/admin/users/:userId/details', "customers.read"],
  ['/api/admin/transactions', "financials.read"],
  ['/api/admin/gateway/inflows', "financials.read"],
  ['/api/admin/reconciliation', "financials.read"],
  ['/api/admin/kyc/docs/generate/:userId', "kyc.read"],
  ['/api/admin/card-transactions', "cards.read"],
  ['/api/admin/cards/reconciliation', "cards.read"],
  ['/api/admin/cards/fx-conversions', "cards.read"],
  ['/api/admin/cards/pci-status', "cards.read"],
  ['/api/admin/card-settings', "cards.read"],
  ['/api/admin/security-events', "security.events.read"],
  ['/api/admin/security-events/summary', "security.events.read"],
  ['/api/admin/audit-log', "audit.read"],
  ['/api/admin/audit-trails', "audit.read"],
  ['/api/admin/users/:userId/suspend', "accounts.restrict"],
];

describe("sensitive admin routes carry a permission check", () => {
  for (const [route, permission] of GATED) {
    it(`${route} requires ${permission}`, () => {
      const line = routes
        .split("\n")
        .find((l) => l.includes(`"${route}"`) && /app\.(get|post|patch|put|delete)\(/.test(l));
      expect(line, `route ${route} not found`).toBeTruthy();
      expect(line, `${route} must not rely on isAdminMiddleware alone`).toContain(
        `requirePermission("${permission}")`,
      );
    });
  }
});

// The department access matrix the admin console must enforce on the backend.
const flags = (role: string): AdminPermission[] => [...ROLE_PERMISSIONS[role as keyof typeof ROLE_PERMISSIONS]];
const roleHas = (role: string, p: AdminPermission) => flags(role).includes(p);

describe("department access matrix", () => {
  it("Support: customer directory and histories, flag-and-escalate, but no financial reports, no review, no restrict", () => {
    expect(roleHas("support", "customers.read")).toBe(true);
    expect(roleHas("support", "transactions.read")).toBe(true);
    expect(roleHas("support", "flags.create")).toBe(true);
    expect(roleHas("support", "flags.read")).toBe(true);
    for (const denied of ["financials.read", "security.events.read", "audit.read", "flags.review", "accounts.restrict", "settlements.manage"] as AdminPermission[]) {
      expect(roleHas("support", denied), `support must NOT hold ${denied}`).toBe(false);
    }
  });

  it("Finance: company-wide financials, but Support does not inherit them", () => {
    expect(roleHas("finance", "financials.read")).toBe(true);
    expect(roleHas("finance", "settlements.read")).toBe(true);
    expect(roleHas("finance", "reconciliation.manage")).toBe(true);
    expect(roleHas("support", "financials.read")).toBe(false);
  });

  it("Compliance: KYC/identity/restriction, plus security events and audit (Security and Audit sit under it), and flag review", () => {
    for (const p of ["kyc.read", "identity.read", "accounts.restrict", "security.events.read", "audit.read", "flags.review"] as AdminPermission[]) {
      expect(roleHas("compliance", p), `compliance should hold ${p}`).toBe(true);
    }
  });

  it("Risk: reviews flags and sees security events, and can restrict", () => {
    for (const p of ["flags.review", "security.events.read", "accounts.restrict"] as AdminPermission[]) {
      expect(roleHas("risk", p)).toBe(true);
    }
  });

  it("Audit (auditor): read-only — every grant ends in .read, and it cannot create, review or restrict", () => {
    for (const p of flags("auditor")) expect(p.endsWith(".read"), `${p} is not read-only`).toBe(true);
    expect(roleHas("auditor", "audit.read")).toBe(true);
    expect(roleHas("auditor", "security.events.read")).toBe(true);
    expect(roleHas("auditor", "financials.read")).toBe(true);
    for (const p of ["flags.create", "flags.review", "accounts.restrict"] as AdminPermission[]) {
      expect(roleHas("auditor", p), `auditor must NOT hold ${p}`).toBe(false);
    }
  });

  it("legacy role flags agree: a support flag grants flags.create but neither financials.read nor accounts.restrict", () => {
    const support = { isAdmin: true, isSupportAdmin: true };
    expect(hasPermission(support, "flags.create")).toBe(true);
    expect(hasPermission(support, "financials.read")).toBe(false);
    expect(hasPermission(support, "accounts.restrict")).toBe(false);
  });
});
