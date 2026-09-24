import {
  ADMIN_PERMISSIONS,
  ROLE_PERMISSIONS,
  SUPER_ADMIN_ONLY_PERMISSIONS,
  type AdminPermission,
  type AdminRole,
} from "../adminPermissions";

export type StaffRole = AdminRole;
export type StaffPermission = AdminPermission;

export const STAFF_ROLES = Object.keys(ROLE_PERMISSIONS) as StaffRole[];

const ROLE_SET: ReadonlySet<string> = new Set(STAFF_ROLES);

export function isStaffRole(value: unknown): value is StaffRole {
  return typeof value === "string" && ROLE_SET.has(value);
}

export function normaliseRoles(raw: unknown): StaffRole[] {
  if (!Array.isArray(raw)) return [];
  const out: StaffRole[] = [];
  for (const r of raw) {
    if (isStaffRole(r) && !out.includes(r)) out.push(r);
  }
  return out;
}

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

export function staffHasPermission(roles: readonly StaffRole[], permission: StaffPermission): boolean {
  return permissionsForRoles(roles).has(permission);
}

export function isSuperAdminRole(roles: readonly StaffRole[]): boolean {
  return roles.includes("super_admin");
}

export function describeStaffAuthority(roles: readonly StaffRole[]): {
  roles: StaffRole[];
  permissions: StaffPermission[];
} {
  return {
    roles: [...roles],
    permissions: [...permissionsForRoles(roles)].sort(),
  };
}

export class StaffPrivilegeError extends Error {
  readonly code = "STAFF_PRIVILEGE_REFUSED";
  constructor(message: string) {
    super(message);
    this.name = "StaffPrivilegeError";
  }
}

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

export { ADMIN_PERMISSIONS as STAFF_PERMISSIONS };
