import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROUTES = readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8");

const MUTATIONS = [
  ["patch", "/api/admin/users/:userId/pnd", "userId"],
  ["patch", "/api/admin/users/:userId/suspend", "userId"],
  ["post", "/api/admin/users/:userId/clear-device", "userId"],
  ["patch", "/api/admin/users/:userId/permissions", "userId"],
  ["patch", "/api/admin/users/:id/unlock-name-edit", "id"],
  ["post", "/api/admin/users/:userId/trigger-pin-reset", "userId"],
  ["post", "/api/admin/users/:userId/unblock", "userId"],
  ["post", "/api/admin/users/:userId/unlock-login", "userId"],
  ["post", "/api/admin/users/:userId/freeze-cards", "userId"],
  ["post", "/api/admin/users/:userId/unfreeze-cards", "userId"],
] as const;

function registration(method: string, path: string): string {
  const needle = `app.${method}("${path}"`;
  const at = ROUTES.indexOf(needle);
  expect(at, `route not found: ${method.toUpperCase()} ${path}`).toBeGreaterThan(-1);
  return ROUTES.slice(at, ROUTES.indexOf("\n", at));
}

describe("super-admin identities are not customer-control targets", () => {
  it.each(MUTATIONS)("guards %s %s using :%s", (method, path, param) => {
    expect(registration(method, path)).toContain(`requireNonSuperAdminTarget("${param}")`);
  });

  it("uses the persisted role and keeps the configured ID as defense in depth", () => {
    const start = ROUTES.indexOf("const requireNonSuperAdminTarget =");
    const end = ROUTES.indexOf("const requireAdminRole =", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const guard = ROUTES.slice(start, end);

    expect(guard).toContain("isSuperAdmin: users.isSuperAdmin");
    expect(guard).toContain("target.isSuperAdmin || isBootstrapSuperAdmin(targetId)");
    expect(guard).toContain("SUPER_ADMIN_TARGET_PROTECTED");
    expect(guard).toContain('status(404).json({ message: "User not found" })');
    expect(guard.indexOf("target.isSuperAdmin")).toBeLessThan(guard.indexOf("next();"));
  });

  it("rejects protected PND and suspension targets before dual-control requests", () => {
    const pnd = registration("patch", "/api/admin/users/:userId/pnd");
    expect(pnd.indexOf("requireNonSuperAdminTarget")).toBeLessThan(
      pnd.indexOf("dualControl(DUAL_CONTROL_ACTIONS.USER_PND_LIFT)"),
    );

    const suspend = registration("patch", "/api/admin/users/:userId/suspend");
    expect(suspend.indexOf("requireNonSuperAdminTarget")).toBeLessThan(
      suspend.indexOf("dualControl(DUAL_CONTROL_ACTIONS.USER_UNSUSPEND)"),
    );
  });
});
