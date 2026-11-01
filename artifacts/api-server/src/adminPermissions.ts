export const ADMIN_PERMISSIONS = [
  "customers.read",
  "customers.update",
  "transactions.read",
  "transactions.review",
  "transactions.hold",
  "transactions.release",
  "refunds.read",
  "refunds.create",
  "refunds.approve",
  "kyc.read",
  "kyc.review",
  "kyc.tier.change",
  "identity.read",
  "identity.audit.read",
  "identity.manage",
  "identity.erase",
  "fraud.review",
  "accounts.restrict",
  "accounts.unrestrict",
  "settlements.read",
  "settlements.manage",
  "reconciliation.manage",
  "providers.read",
  "providers.manage",
  "bills.catalogue.read",
  "bills.catalogue.manage",
  "cards.read",
  "cards.manage",
  "fees.read",
  "fees.manage",
  "limits.read",
  "limits.manage",
  "webhooks.read",
  "webhooks.replay",
  "email.campaigns.read",
  "email.campaigns.send",
  "email.inbound.read",
  "email.subscribers.manage",
  "admins.manage",
  "roles.manage",
  "security.manage",
  "system.config.manage",
  // Company-wide financial records: revenue, inflows, settlements, reconciliation, financial exports.
  "financials.read",
  // Security events, suspicious logins, device/session and authentication incidents.
  "security.events.read",
  // Audit trails: staff actions and sensitive-data-access records. Read-only; the tables are append-only.
  "audit.read",
  // Suspicious-activity flags: raise, view status, and review (claim + decide). Review never blocks an
  // account by itself; a restriction still goes through accounts.restrict and dual control.
  "flags.create",
  "flags.read",
  "flags.review",
] as const;

export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];

const PERMISSION_SET: ReadonlySet<string> = new Set(ADMIN_PERMISSIONS);

export function isAdminPermission(value: string): value is AdminPermission {
  return PERMISSION_SET.has(value);
}

export type AdminRole =
  | "super_admin"
  | "operations"
  | "finance"
  | "compliance"
  | "support"
  | "risk"
  | "technical"
  | "auditor";

export const SUPER_ADMIN_ONLY_PERMISSIONS: readonly AdminPermission[] = [
  "admins.manage",
  "roles.manage",
  "security.manage",
  "system.config.manage",
  // Irreversible: wipes a closed customer's identity evidence once its retention has expired.
  "identity.erase",
] as const;

export const ROLE_PERMISSIONS: Record<AdminRole, readonly AdminPermission[]> = {
  super_admin: [...ADMIN_PERMISSIONS],

  operations: [
    "customers.read",
    "customers.update",
    "transactions.read",
    "transactions.review",
    "refunds.read",
    "kyc.read",
    "cards.read",
    "providers.read",
    "bills.catalogue.read",
    "bills.catalogue.manage",
    "settlements.read",
    "fees.read",
    "limits.read",
    "webhooks.read",
    // Operations investigate, so they may raise and track a flag, but not decide one.
    "flags.create",
    "flags.read",
  ],

  finance: [
    "customers.read",
    "transactions.read",
    "transactions.review",
    "transactions.hold",
    "transactions.release",
    "refunds.read",
    "refunds.create",
    "refunds.approve",
    "settlements.read",
    "settlements.manage",
    "reconciliation.manage",
    "fees.read",
    "fees.manage",
    "limits.read",
    "limits.manage",
    "webhooks.read",
    "webhooks.replay",
    // Company-wide financial reports, revenue and inflows. Not granted to support.
    "financials.read",
    "flags.create",
    "flags.read",
  ],

  compliance: [
    "customers.read",
    "customers.update",
    "transactions.read",
    "transactions.review",
    "kyc.read",
    "kyc.review",
    "kyc.tier.change",
    "identity.read",
    "identity.audit.read",
    "identity.manage",
    "fraud.review",
    "accounts.restrict",
    "accounts.unrestrict",
    "limits.read",
    // Security and Audit sit under Compliance: it sees security events and audit trails,
    // and it reviews (approves/rejects) the flags Support and others raise.
    "security.events.read",
    "audit.read",
    "flags.create",
    "flags.read",
    "flags.review",
  ],

  support: [
    "customers.read",
    "transactions.read",
    "refunds.read",
    "kyc.read",
    "cards.read",
    "email.inbound.read",
    "email.campaigns.read",
    // Support may flag a suspicious customer/transaction for Compliance or Risk and track its
    // status, but cannot review/decide it, and cannot restrict an account.
    "flags.create",
    "flags.read",
  ],

  risk: [
    "customers.read",
    "transactions.read",
    "transactions.review",
    "transactions.hold",
    "fraud.review",
    "accounts.restrict",
    "accounts.unrestrict",
    "limits.read",
    "security.events.read",
    "flags.create",
    "flags.read",
    "flags.review",
  ],

  technical: [
    "providers.read",
    "providers.manage",
    "cards.read",
    "cards.manage",
    "bills.catalogue.read",
    "webhooks.read",
    "webhooks.replay",
    "reconciliation.manage",
    "transactions.read",
  ],

  auditor: ADMIN_PERMISSIONS.filter((p) => p.endsWith(".read")),
};

export interface AdminRoleFlags {
  isAdmin?: boolean | null;
  isSuperAdmin?: boolean | null;
  isFinanceAdmin?: boolean | null;
  isComplianceAdmin?: boolean | null;
  isSupportAdmin?: boolean | null;
  isCardAdmin?: boolean | null;
}

export function rolesForUser(user: AdminRoleFlags | null | undefined): AdminRole[] {
  if (!user) return [];
  const roles: AdminRole[] = [];
  if (user.isSuperAdmin) roles.push("super_admin");
  if (user.isFinanceAdmin) roles.push("finance");
  if (user.isComplianceAdmin) roles.push("compliance");
  if (user.isSupportAdmin) roles.push("support");
  if (user.isCardAdmin) roles.push("technical");
  return roles;
}

export function permissionsForUser(user: AdminRoleFlags | null | undefined): Set<AdminPermission> {
  const out = new Set<AdminPermission>();
  for (const role of rolesForUser(user)) {
    for (const p of ROLE_PERMISSIONS[role]) {
      if (role !== "super_admin" && SUPER_ADMIN_ONLY_PERMISSIONS.includes(p)) continue;
      out.add(p);
    }
  }
  return out;
}

export function hasPermission(
  user: AdminRoleFlags | null | undefined,
  permission: AdminPermission,
): boolean {
  return permissionsForUser(user).has(permission);
}

export function cardPermissionsFor(user: AdminRoleFlags | null | undefined): AdminPermission[] {
  return user?.isCardAdmin || user?.isSuperAdmin ? ["cards.read", "cards.manage"] : [];
}

export class PrivilegeEscalationError extends Error {
  readonly code = "PRIVILEGE_ESCALATION_REFUSED";
  constructor(message: string) {
    super(message);
    this.name = "PrivilegeEscalationError";
  }
}

export interface RoleChangeRequest {
  isAdmin?: boolean;
  isSuperAdmin?: boolean;
  isFinanceAdmin?: boolean;
  isComplianceAdmin?: boolean;
  isSupportAdmin?: boolean;
  isCardAdmin?: boolean;
}

export function assertRoleChangeAllowed(args: {
  actor: (AdminRoleFlags & { id: string }) | null | undefined;
  targetUserId: string;
  target: AdminRoleFlags | null | undefined;
  changes: RoleChangeRequest;
}): void {
  const { actor, targetUserId, target, changes } = args;
  if (!actor) throw new PrivilegeEscalationError("No acting administrator.");

  if (actor.id === targetUserId) {
    throw new PrivilegeEscalationError(
      "An administrator cannot change their own roles or permissions. Ask another Super Admin.",
    );
  }
  if (!hasPermission(actor, "roles.manage")) {
    throw new PrivilegeEscalationError("Changing administrator roles requires roles.manage.");
  }
  if (changes.isSuperAdmin === true && !actor.isSuperAdmin) {
    throw new PrivilegeEscalationError("Only a Super Admin can create another Super Admin.");
  }
  if (target?.isSuperAdmin && !actor.isSuperAdmin) {
    throw new PrivilegeEscalationError("Only a Super Admin can modify another Super Admin.");
  }
}

export function assertNotLastSuperAdmin(args: {
  target: AdminRoleFlags | null | undefined;
  changes: RoleChangeRequest;
  remainingSuperAdmins: number;
  action?: string;
}): void {
  const losingSuperAdmin =
    !!args.target?.isSuperAdmin &&
    (args.changes.isSuperAdmin === false || args.changes.isAdmin === false);
  if (!losingSuperAdmin) return;
  if (args.remainingSuperAdmins <= 0) {
    throw new PrivilegeEscalationError(
      `Refusing to ${args.action ?? "modify"} the last Super Admin — the platform would have no ` +
        `administrator who can grant roles. Promote another Super Admin first.`,
    );
  }
}

export function assertCanRemoveAdmin(args: {
  actor: (AdminRoleFlags & { id: string }) | null | undefined;
  targetUserId: string;
  target: AdminRoleFlags | null | undefined;
  remainingSuperAdmins: number;
}): void {
  if (!args.actor) throw new PrivilegeEscalationError("No acting administrator.");
  if (!hasPermission(args.actor, "admins.manage")) {
    throw new PrivilegeEscalationError("Removing an administrator requires admins.manage.");
  }
  if (args.actor.id === args.targetUserId) {
    throw new PrivilegeEscalationError("An administrator cannot remove their own access.");
  }
  if (args.target?.isSuperAdmin && args.remainingSuperAdmins <= 0) {
    throw new PrivilegeEscalationError(
      "Refusing to remove the last Super Admin. Promote another Super Admin first.",
    );
  }
}

export function describeAdminAuthority(user: AdminRoleFlags | null | undefined): {
  roles: AdminRole[];
  permissions: AdminPermission[];
} {
  return {
    roles: rolesForUser(user),
    permissions: [...permissionsForUser(user)].sort(),
  };
}
