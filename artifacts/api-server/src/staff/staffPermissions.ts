/**
 * Staff authorization: ROLES (held on the staff account) → PERMISSIONS → ACTIONS.
 *
 * ## What is different from `adminPermissions.ts`, and what is deliberately shared
 *
 * The PERMISSION CATALOGUE and the ROLE→PERMISSION table are a policy decision about what each job
 * is allowed to touch, and that decision does not change because the identity moved off the
 * customer table. So they are imported from `adminPermissions.ts` and reused verbatim — one
 * catalogue, one place to review "who can do what", no drift between the two systems while the old
 * one is being retired.
 *
 * What changes is the SOURCE of a caller's roles. `adminPermissions.ts` derives them from boolean
 * columns on a `users` row (`rolesForUser`). Here they come straight off `staff_accounts.roles`,
 * an explicit array on the staff identity. There is no customer row in the derivation and no
 * privilege flag to inherit — which is the whole point of the overhaul.
 *
 * The escalation guards live here too, rewritten to operate on role arrays and staff-account ids
 * rather than user rows, because "may this staff member change that staff member's roles" is the
 * question every privilege-escalation bug is a wrong answer to.
 */

import {
  ADMIN_PERMISSIONS,
  ROLE_PERMISSIONS,
  SUPER_ADMIN_ONLY_PERMISSIONS,
  type AdminPermission,
  type AdminRole,
} from "../adminPermissions";

/** A staff role is exactly an admin role — the catalogue is shared on purpose. */
export type StaffRole = AdminRole;
export type StaffPermission = AdminPermission;

/** Every role the model supports, taken from the shared table so the two cannot diverge. */
export const STAFF_ROLES = Object.keys(ROLE_PERMISSIONS) as StaffRole[];

const ROLE_SET: ReadonlySet<string> = new Set(STAFF_ROLES);

export function isStaffRole(value: unknown): value is StaffRole {
  return typeof value === "string" && ROLE_SET.has(value);
}

/**
 * Normalise the raw `roles` array off a staff row into a clean, de-duplicated list of valid roles.
 *
 * A stored array that somehow contains an unknown string (a hand-edited row, a renamed role)
 * contributes nothing rather than throwing — an authorization function that crashes on bad data
 * fails OPEN for whoever calls it in a `try`, and the safe direction here is to grant less.
 */
export function normaliseRoles(raw: unknown): StaffRole[] {
  if (!Array.isArray(raw)) return [];
  const out: StaffRole[] = [];
  for (const r of raw) {
    if (isStaffRole(r) && !out.includes(r)) out.push(r);
  }
  return out;
}

/**
 * Every permission a set of roles carries.
 *
 * The escalation permissions (managing admins, editing roles, changing security or system config)
 * remain super-admin-only regardless of what the table says — so a future edit that mistakenly
 * lists one against `finance` still cannot hand it out. Same rule as `permissionsForUser`, applied
 * to roles directly.
 */
export function permissionsForRoles(roles: readonly StaffRole[]): Set<StaffPermission> {
  const out = new Set<StaffPermission>();
  for (const role of roles) {
    const perms = ROLE_PERMISSIONS[role];
    if (!perms) continue;
    for (const p of perms) {
      if (role !== "super_admin" && SUPER_ADMIN_ONLY_PERMISSIONS.includes(p)) continue;
      out.add(p);
    }
  }
  return out;
}

/** The authorization question a staff route asks. */
export function staffHasPermission(roles: readonly StaffRole[], permission: StaffPermission): boolean {
  return permissionsForRoles(roles).has(permission);
}

export function isSuperAdminRole(roles: readonly StaffRole[]): boolean {
  return roles.includes("super_admin");
}

/** For the console and diagnostics: what does this staff account actually hold? */
export function describeStaffAuthority(roles: readonly StaffRole[]): {
  roles: StaffRole[];
  permissions: StaffPermission[];
} {
  return {
    roles: [...roles],
    permissions: [...permissionsForRoles(roles)].sort(),
  };
}

/* ────────────────────────────────────────────────────────────────────────────
 * Escalation guards. "May this actor make this change to this target account?"
 * ──────────────────────────────────────────────────────────────────────────── */

export class StaffPrivilegeError extends Error {
  readonly code = "STAFF_PRIVILEGE_REFUSED";
  constructor(message: string) {
    super(message);
    this.name = "StaffPrivilegeError";
  }
}

/**
 * Refuse a role change that would escalate the actor's own privilege, or be made by someone who
 * cannot manage roles at all. Mirrors `assertRoleChangeAllowed` but in terms of role arrays and
 * staff-account ids.
 *
 *  1. Nobody edits their own roles — not even a super-admin (who already holds everything, so it
 *     costs them nothing and closes the self-grant path).
 *  2. Only `roles.manage` (super-admin-only) may change roles at all.
 *  3. Creating a super-admin requires being one.
 *  4. Modifying an existing super-admin requires being one.
 */
export function assertStaffRoleChangeAllowed(args: {
  actorId: string;
  actorRoles: readonly StaffRole[];
  targetId: string;
  targetRoles: readonly StaffRole[];
  nextRoles: readonly StaffRole[];
}): void {
  const { actorId, actorRoles, targetId, targetRoles, nextRoles } = args;
  if (actorId === targetId) {
    throw new StaffPrivilegeError(
      "A staff member cannot change their own roles. Ask another super administrator.",
    );
  }
  if (!staffHasPermission(actorRoles, "roles.manage")) {
    throw new StaffPrivilegeError("Changing staff roles requires roles.manage.");
  }
  const grantingSuper = nextRoles.includes("super_admin") && !targetRoles.includes("super_admin");
  if (grantingSuper && !isSuperAdminRole(actorRoles)) {
    throw new StaffPrivilegeError("Only a super administrator can create another super administrator.");
  }
  if (targetRoles.includes("super_admin") && !isSuperAdminRole(actorRoles)) {
    throw new StaffPrivilegeError("Only a super administrator can modify another super administrator.");
  }
}

/**
 * Refuse the change that leaves the platform with no active super-admin.
 *
 * `remainingSuperAdmins` EXCLUDES the target and counts only ACTIVE accounts, supplied by the
 * caller because this module holds no database handle. Demoting or suspending the last one is
 * unrecoverable without a bootstrap seed, and a platform whose only way back in is an environment
 * variable is one bad deploy from being locked out of its own console.
 */
export function assertNotLastSuperAdmin(args: {
  targetRoles: readonly StaffRole[];
  losingSuperAdmin: boolean;
  remainingSuperAdmins: number;
  action?: string;
}): void {
  if (!args.targetRoles.includes("super_admin")) return;
  if (!args.losingSuperAdmin) return;
  if (args.remainingSuperAdmins <= 0) {
    throw new StaffPrivilegeError(
      `Refusing to ${args.action ?? "modify"} the last super administrator — the platform would ` +
        `have no one who can grant roles. Promote another super administrator first.`,
    );
  }
}

/** The full catalogue, re-exported so a staff route can name a permission without a second import. */
export { ADMIN_PERMISSIONS as STAFF_PERMISSIONS };
