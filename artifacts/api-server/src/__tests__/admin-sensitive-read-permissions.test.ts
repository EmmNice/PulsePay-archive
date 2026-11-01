import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const routes = fs.readFileSync(path.resolve(__dirname, "..", "routes", "routes.ts"), "utf8");

// Sensitive admin routes that must check a specific permission, not just "is a staff member".
// Each entry is the route path and the permission its registration line must carry.
const GATED: Array<[string, string]> = [
  ['/api/admin/users/:userId/details', "customers.read"],
  ['/api/admin/kyc/docs/generate/:userId', "kyc.read"],
  ['/api/admin/card-transactions', "cards.read"],
  ['/api/admin/cards/reconciliation', "cards.read"],
  ['/api/admin/cards/fx-conversions', "cards.read"],
  ['/api/admin/cards/pci-status', "cards.read"],
  ['/api/admin/card-settings', "cards.read"],
  ['/api/admin/gateway/inflows', "transactions.read"],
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
