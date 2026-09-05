/**
 * Permission-based admin authorization: ROLE → PERMISSION → ACTION.
 *
 * Behavioural, not source-matching — every assertion calls the real functions, because the
 * question that matters is what the authorization layer ANSWERS.
 *
 * The properties worth pinning are the ones a privilege-escalation bug is a wrong answer to:
 * who holds what, who may change it, and what can never be granted or removed.
 */
import { describe, expect, it } from "vitest";
import {
  ADMIN_PERMISSIONS,
  ROLE_PERMISSIONS,
  SUPER_ADMIN_ONLY_PERMISSIONS,
  PrivilegeEscalationError,
  assertCanRemoveAdmin,
  assertNotLastSuperAdmin,
  assertRoleChangeAllowed,
  describeAdminAuthority,
  hasPermission,
  isAdminPermission,
  permissionsForUser,
  rolesForUser,
  type AdminRole,
} from "../adminPermissions";

const SUPER = { id: "super-1", isAdmin: true, isSuperAdmin: true };
const FINANCE = { id: "fin-1", isAdmin: true, isFinanceAdmin: true };
const COMPLIANCE = { id: "comp-1", isAdmin: true, isComplianceAdmin: true };
const SUPPORT = { id: "sup-1", isAdmin: true, isSupportAdmin: true };
const PLAIN_ADMIN = { id: "plain-1", isAdmin: true };

describe("the catalogue is coherent", () => {
  it("has no duplicate permissions", () => {
    expect(new Set(ADMIN_PERMISSIONS).size).toBe(ADMIN_PERMISSIONS.length);
  });

  it("every role's permissions are real permissions", () => {
    // A typo in ROLE_PERMISSIONS would otherwise silently grant nothing, which is the
    // failure mode that looks like a working control.
    for (const [role, perms] of Object.entries(ROLE_PERMISSIONS)) {
      for (const p of perms) {
        expect(isAdminPermission(p), `${role} lists unknown permission ${p}`).toBe(true);
      }
    }
  });

  it("the Super Admin holds every permission", () => {
    const held = permissionsForUser(SUPER);
    for (const p of ADMIN_PERMISSIONS) {
      expect(held.has(p), `Super Admin is missing ${p}`).toBe(true);
    }
  });
});

describe("escalation permissions belong to the Super Admin alone", () => {
  it("no other role can hold them, whatever the table says", () => {
    /*
     * THE central guard. `admins.manage`, `roles.manage`, `security.manage` and
     * `system.config.manage` can each be used to acquire more power, so a role holding one has
     * a two-step path to full authority. `permissionsForUser` strips them from every non-super
     * role, so even a mistaken future edit to ROLE_PERMISSIONS cannot grant them.
     */
    for (const user of [FINANCE, COMPLIANCE, SUPPORT, PLAIN_ADMIN]) {
      for (const p of SUPER_ADMIN_ONLY_PERMISSIONS) {
        expect(hasPermission(user, p), `${user.id} must not hold ${p}`).toBe(false);
      }
    }
    for (const p of SUPER_ADMIN_ONLY_PERMISSIONS) {
      expect(hasPermission(SUPER, p)).toBe(true);
    }
  });
});

describe("roles carry only what they should", () => {
  it("a bare isAdmin flag grants NO permissions", () => {
    /*
     * A flag every administrator holds distinguishes nobody. Treating it as a role would hand
     * every admin the union of everything it implied — which is the model this replaces.
     */
    expect(rolesForUser(PLAIN_ADMIN)).toEqual([]);
    expect(permissionsForUser(PLAIN_ADMIN).size).toBe(0);
  });

  it("support cannot move money or change limits", () => {
    for (const p of ["refunds.approve", "refunds.create", "limits.manage", "fees.manage", "settlements.manage"] as const) {
      expect(hasPermission(SUPPORT, p), `support must not hold ${p}`).toBe(false);
    }
  });

  it("finance can approve a refund; compliance cannot", () => {
    expect(hasPermission(FINANCE, "refunds.approve")).toBe(true);
    expect(hasPermission(COMPLIANCE, "refunds.approve")).toBe(false);
  });

  it("only compliance (and super) may change a KYC tier", () => {
    /*
     * Raising a tier raises money/velocity limits. This was previously reachable behind the
     * generic admin gate — the permission model is what makes that a table fact rather than
     * something to re-discover by reading route middleware.
     */
    expect(hasPermission(COMPLIANCE, "kyc.tier.change")).toBe(true);
    expect(hasPermission(SUPER, "kyc.tier.change")).toBe(true);
    expect(hasPermission(FINANCE, "kyc.tier.change")).toBe(false);
    expect(hasPermission(SUPPORT, "kyc.tier.change")).toBe(false);
  });

  it("the auditor role is genuinely read-only", () => {
    const auditor = ROLE_PERMISSIONS.auditor;
    expect(auditor.length).toBeGreaterThan(0);
    for (const p of auditor) expect(p.endsWith(".read"), `${p} is not a read permission`).toBe(true);
  });

  it("every declared role resolves to at least one permission", () => {
    for (const role of Object.keys(ROLE_PERMISSIONS) as AdminRole[]) {
      expect(ROLE_PERMISSIONS[role].length, `${role} grants nothing`).toBeGreaterThan(0);
    }
  });
});

describe("privilege escalation is refused", () => {
  it("nobody edits their own roles — not even the Super Admin", () => {
    /*
     * An actor who can grant themselves a role does not need any other check to be wrong. The
     * Super Admin already holds everything, so this costs them nothing and removes the whole
     * class of self-promotion bug.
     */
    expect(() =>
      assertRoleChangeAllowed({
        actor: SUPER,
        targetUserId: SUPER.id,
        target: SUPER,
        changes: { isFinanceAdmin: true },
      }),
    ).toThrow(PrivilegeEscalationError);
  });

  it("a non-super admin cannot change roles at all", () => {
    expect(() =>
      assertRoleChangeAllowed({
        actor: FINANCE,
        targetUserId: "victim",
        target: PLAIN_ADMIN,
        changes: { isFinanceAdmin: true },
      }),
    ).toThrow(/roles\.manage/);
  });

  it("a non-super admin cannot mint a Super Admin", () => {
    expect(() =>
      assertRoleChangeAllowed({
        actor: COMPLIANCE,
        targetUserId: "victim",
        target: PLAIN_ADMIN,
        changes: { isSuperAdmin: true },
      }),
    ).toThrow(PrivilegeEscalationError);
  });

  it("a Super Admin CAN promote somebody else", () => {
    // The control must not be so tight that the owner cannot delegate.
    expect(() =>
      assertRoleChangeAllowed({
        actor: SUPER,
        targetUserId: "colleague",
        target: PLAIN_ADMIN,
        changes: { isSuperAdmin: true },
      }),
    ).not.toThrow();
  });

  it("only a Super Admin may modify an existing Super Admin", () => {
    expect(() =>
      assertRoleChangeAllowed({
        actor: FINANCE,
        targetUserId: "other-super",
        target: { isAdmin: true, isSuperAdmin: true },
        changes: { isFinanceAdmin: true },
      }),
    ).toThrow(PrivilegeEscalationError);
  });
});

describe("the last Super Admin cannot be removed", () => {
  it("refuses to demote the only one", () => {
    /*
     * Unrecoverable without the ADMIN_USER_ID bootstrap identity, and a platform whose only
     * route back into its own admin console is an environment variable is one bad deploy from
     * being locked out.
     */
    expect(() =>
      assertNotLastSuperAdmin({
        target: { isSuperAdmin: true },
        changes: { isSuperAdmin: false },
        remainingSuperAdmins: 0,
        action: "demote",
      }),
    ).toThrow(/last Super Admin/i);
  });

  it("refuses to strip admin from the only Super Admin", () => {
    expect(() =>
      assertNotLastSuperAdmin({
        target: { isSuperAdmin: true },
        changes: { isAdmin: false },
        remainingSuperAdmins: 0,
      }),
    ).toThrow(/last Super Admin/i);
  });

  it("allows the demotion once a second Super Admin exists", () => {
    expect(() =>
      assertNotLastSuperAdmin({
        target: { isSuperAdmin: true },
        changes: { isSuperAdmin: false },
        remainingSuperAdmins: 1,
      }),
    ).not.toThrow();
  });

  it("does not interfere with changes that keep the super-admin flag", () => {
    expect(() =>
      assertNotLastSuperAdmin({
        target: { isSuperAdmin: true },
        changes: { isFinanceAdmin: true },
        remainingSuperAdmins: 0,
      }),
    ).not.toThrow();
  });

  it("refuses to delete the last Super Admin, and refuses self-removal", () => {
    expect(() =>
      assertCanRemoveAdmin({
        actor: SUPER,
        targetUserId: "other-super",
        target: { isSuperAdmin: true },
        remainingSuperAdmins: 0,
      }),
    ).toThrow(/last Super Admin/i);

    expect(() =>
      assertCanRemoveAdmin({
        actor: SUPER,
        targetUserId: SUPER.id,
        target: SUPER,
        remainingSuperAdmins: 5,
      }),
    ).toThrow(/own access/i);
  });

  it("requires admins.manage to remove an administrator at all", () => {
    expect(() =>
      assertCanRemoveAdmin({
        actor: FINANCE,
        targetUserId: "someone",
        target: PLAIN_ADMIN,
        remainingSuperAdmins: 3,
      }),
    ).toThrow(/admins\.manage/);
  });
});

describe("authority is describable, for the console and for audit", () => {
  it("reports the roles and the sorted permission set", () => {
    const d = describeAdminAuthority(FINANCE);
    expect(d.roles).toContain("finance");
    expect(d.permissions).toContain("refunds.approve");
    expect([...d.permissions]).toEqual([...d.permissions].sort());
    // And it never reports an escalation permission for a non-super role.
    for (const p of SUPER_ADMIN_ONLY_PERMISSIONS) expect(d.permissions).not.toContain(p);
  });

  it("an account with no roles has no authority", () => {
    expect(describeAdminAuthority(PLAIN_ADMIN)).toEqual({ roles: [], permissions: [] });
    expect(describeAdminAuthority(null)).toEqual({ roles: [], permissions: [] });
  });
});
