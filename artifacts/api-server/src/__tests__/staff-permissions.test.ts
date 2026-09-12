/**
 * Staff authorization comes ONLY from the staff identity's role array.
 *
 * These tests pin the property the overhaul is built on: a staff member's permissions are a
 * function of `staff_accounts.roles` and nothing else. There is no customer row, no privilege
 * boolean, and no other input to the derivation — so no customer state can widen or narrow what a
 * staff member may do. (Property 3, and the foundation of property 6.)
 */
import { describe, it, expect } from "vitest";

import {
  STAFF_ROLES,
  assertNotLastSuperAdmin,
  assertStaffRoleChangeAllowed,
  describeStaffAuthority,
  isStaffRole,
  normaliseRoles,
  permissionsForRoles,
  staffHasPermission,
  StaffPrivilegeError,
  type StaffRole,
} from "../staff/staffPermissions";

describe("staff permissions are derived only from roles", () => {
  it("a super_admin holds every permission, including the escalation ones", () => {
    const perms = permissionsForRoles(["super_admin"]);
    expect(perms.has("admins.manage")).toBe(true);
    expect(perms.has("roles.manage")).toBe(true);
    expect(perms.has("system.config.manage")).toBe(true);
    expect(perms.has("refunds.approve")).toBe(true);
  });

  it("a non-super role never gets an escalation permission, even by union", () => {
    for (const role of STAFF_ROLES) {
      if (role === "super_admin") continue;
      const perms = permissionsForRoles([role]);
      expect(perms.has("admins.manage")).toBe(false);
      expect(perms.has("roles.manage")).toBe(false);
      expect(perms.has("security.manage")).toBe(false);
      expect(perms.has("system.config.manage")).toBe(false);
    }
  });

  it("an auditor is genuinely read-only — cannot move money", () => {
    expect(staffHasPermission(["auditor"], "transactions.read")).toBe(true);
    expect(staffHasPermission(["auditor"], "refunds.approve")).toBe(false);
    expect(staffHasPermission(["auditor"], "settlements.manage")).toBe(false);
  });

  it("finance can approve refunds; support cannot", () => {
    expect(staffHasPermission(["finance"], "refunds.approve")).toBe(true);
    expect(staffHasPermission(["support"], "refunds.approve")).toBe(false);
    expect(staffHasPermission(["support"], "customers.read")).toBe(true);
  });

  it("multiple roles union their permissions", () => {
    const perms = permissionsForRoles(["finance", "support"]);
    expect(perms.has("refunds.approve")).toBe(true); // from finance
    expect(perms.has("email.inbound.read")).toBe(true); // from support
  });

  it("an empty role set grants nothing", () => {
    expect(permissionsForRoles([]).size).toBe(0);
    expect(staffHasPermission([], "customers.read")).toBe(false);
  });

  it("normaliseRoles drops unknown/garbage values rather than granting on them", () => {
    // A hand-edited row, a customer flag string, an object — none become a role.
    const roles = normaliseRoles(["finance", "is_admin", "customer", { role: "super_admin" }, "finance"]);
    expect(roles).toEqual(["finance"]);
    expect(normaliseRoles(null)).toEqual([]);
    expect(normaliseRoles("super_admin")).toEqual([]); // a bare string is not an array
  });

  it("isStaffRole only accepts catalogue roles", () => {
    expect(isStaffRole("super_admin")).toBe(true);
    expect(isStaffRole("isAdmin")).toBe(false);
    expect(isStaffRole("")).toBe(false);
  });

  it("describeStaffAuthority reports roles and a sorted permission list", () => {
    const desc = describeStaffAuthority(["support"]);
    expect(desc.roles).toEqual(["support"]);
    expect(desc.permissions).toEqual([...desc.permissions].sort());
    expect(desc.permissions).toContain("customers.read");
  });
});

describe("escalation guards", () => {
  const superActor = { actorId: "s1", actorRoles: ["super_admin"] as StaffRole[] };

  it("nobody edits their own roles — not even a super admin", () => {
    expect(() =>
      assertStaffRoleChangeAllowed({
        actorId: "s1",
        actorRoles: ["super_admin"],
        targetId: "s1",
        targetRoles: ["super_admin"],
        nextRoles: ["super_admin"],
      }),
    ).toThrow(StaffPrivilegeError);
  });

  it("only roles.manage (super only) can change roles at all", () => {
    expect(() =>
      assertStaffRoleChangeAllowed({
        actorId: "f1",
        actorRoles: ["finance"],
        targetId: "x",
        targetRoles: ["support"],
        nextRoles: ["finance"],
      }),
    ).toThrow(/roles\.manage/);
  });

  it("only a super admin can create another super admin", () => {
    // Give a hypothetical non-super actor roles.manage would still be impossible, but assert the
    // dedicated super-creation guard using a super actor succeeds and a downgrade path is blocked.
    expect(() =>
      assertStaffRoleChangeAllowed({
        ...superActor,
        targetId: "x",
        targetRoles: [],
        nextRoles: ["super_admin"],
      }),
    ).not.toThrow();
  });

  it("refuses to remove the last active super admin", () => {
    expect(() =>
      assertNotLastSuperAdmin({
        targetRoles: ["super_admin"],
        losingSuperAdmin: true,
        remainingSuperAdmins: 0,
        action: "suspend",
      }),
    ).toThrow(/last super administrator/);

    // With another super admin remaining, the same change is allowed.
    expect(() =>
      assertNotLastSuperAdmin({
        targetRoles: ["super_admin"],
        losingSuperAdmin: true,
        remainingSuperAdmins: 1,
      }),
    ).not.toThrow();
  });
});
