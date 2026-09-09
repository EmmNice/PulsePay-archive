/**
 * Admin authorization: ROLE → PERMISSION → ACTION.
 *
 * ## What this replaces, and what it deliberately does not
 *
 * Admin authorization was role-based: a route named a ROLE
 * (`isFinanceAdminMiddleware`) and the role was the whole answer. That works until two
 * things happen, and both already had:
 *
 *  1. **A role acquires powers nobody chose to give it.** Adding a money endpoint behind
 *     "finance" silently grants it to everyone who is finance, with no record of the decision
 *     and nothing to review. The audit question "who can approve a refund?" could only be
 *     answered by grepping middleware.
 *  2. **A capability needs to move between roles.** Raising a customer's KYC tier raises their
 *     money limits, so it belongs to compliance — but it sat behind the generic admin gate for
 *     exactly as long as nobody re-read the route list. That was found and fixed by hand; a
 *     permission model makes it a one-line table change instead of an archaeology exercise.
 *
 * So routes now name the PERMISSION they need (`refunds.approve`), roles are bundles of
 * permissions, and the role→permission table below is the single reviewable answer to "who can
 * do what".
 *
 * **This does not rewrite the existing gates.** `requireAdminRole` keeps its session check, its
 * IP/User-Agent binding, its refusal logging and its uniform 404 — `requirePermission` is built
 * on the same choke point in `routes.ts` and inherits all of it. Existing role middleware stays
 * mounted; the permission check is additive, so a deployment cannot lose a control by adopting
 * this. Nothing here weakens a check that currently passes.
 *
 * ## Why the role flags stay boolean columns
 *
 * `users.isSuperAdmin`, `isFinanceAdmin`, `isComplianceAdmin`, `isSupportAdmin`, `isCardAdmin`
 * already exist, are already audited on change, and are already the thing the admin console
 * edits. Introducing a `roles` table and a join would be a migration and a new write path in
 * exchange for the same information. The roles below are DERIVED from those columns, so this is
 * a new way to ASK the question rather than a new place to store the answer.
 *
 * Two roles from the target design have no column yet — Operations and Read-Only Auditor. They
 * are defined here so the architecture supports them, and they are unreachable until a column
 * (or a mapping) is added. That is the point of separating the catalogue from the storage:
 * adding the role later is a table edit, not a redesign.
 */

/**
 * Every distinct thing an administrator can be authorised to do.
 *
 * Named `resource.verb` so the catalogue sorts by the thing being acted on, which is how
 * somebody reviewing "what can touch money?" actually reads it.
 *
 * Adding a permission here without adding it to a role in ROLE_PERMISSIONS makes it
 * unreachable by everyone except the Super Admin — which is the safe direction to fail.
 */
export const ADMIN_PERMISSIONS = [
  // Customers
  "customers.read",
  "customers.update",
  // Transactions
  "transactions.read",
  "transactions.review",
  "transactions.hold",
  "transactions.release",
  // Refunds
  "refunds.read",
  "refunds.create",
  "refunds.approve",
  // KYC / compliance
  "kyc.read",
  "kyc.review",
  "kyc.tier.change",
  "fraud.review",
  "accounts.restrict",
  "accounts.unrestrict",
  // Money operations
  "settlements.read",
  "settlements.manage",
  "reconciliation.manage",
  // Providers & cards
  "providers.read",
  "providers.manage",
  /*
   * ── Bill catalogue ─────────────────────────────────────────────────────────
   *
   * Separate from `providers.*` on purpose. Those govern the provider integrations themselves —
   * credentials, chain order, which vendor serves a capability. These govern the STOREFRONT: which
   * billers and packages customers see, what they are called, how they are ordered, and which
   * provider code each one vends through.
   *
   * The split matters because the two jobs sit with different people. Curating a bouquet list is
   * merchandising and belongs to operations; re-pointing a provider integration is not. Bundling
   * them would mean anyone who could rename "DStv Padi" could also change which vendor takes the
   * money.
   *
   * `manage` covers create, edit, enable/disable, reorder, feature, archive AND provider mapping.
   * Mapping is not split out further: a mapping with no product to attach to is meaningless, and an
   * operator who can create the product but not map it can only produce an unbuyable one.
   */
  "bills.catalogue.read",
  "bills.catalogue.manage",
  "cards.read",
  "cards.manage",
  // Financial configuration
  "fees.read",
  "fees.manage",
  "limits.read",
  "limits.manage",
  // Webhooks
  "webhooks.read",
  "webhooks.replay",
  /*
   * ── Email ──────────────────────────────────────────────────────────────────
   *
   * FOUR permissions, not one, and the split is the point.
   *
   * `email.campaigns.send` is the dangerous one: it reaches every customer's inbox, cannot be
   * recalled, and a mistake stays in the inbox permanently. It is deliberately NOT implied by any
   * read permission and belongs to no role but super_admin below.
   *
   * `email.inbound.read` is a support capability — reading what customers sent us. Bundling it with
   * sending would mean every support agent who needs to see an unmatched customer email could also
   * mail the entire user base, which is the escalation this separation exists to prevent.
   *
   * `email.subscribers.manage` is separate again because suppressing or UN-suppressing an address
   * changes whether a customer receives security mail. Un-suppressing a genuinely dead address also
   * re-damages the sending reputation for everyone, so it is a decision someone is accountable for.
   */
  "email.campaigns.read",
  "email.campaigns.send",
  "email.inbound.read",
  "email.subscribers.manage",
  // Platform administration
  "admins.manage",
  "roles.manage",
  "security.manage",
  "system.config.manage",
] as const;

export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];

const PERMISSION_SET: ReadonlySet<string> = new Set(ADMIN_PERMISSIONS);

export function isAdminPermission(value: string): value is AdminPermission {
  return PERMISSION_SET.has(value);
}

/** The roles the authorization model supports. */
export type AdminRole =
  | "super_admin"
  | "operations"
  | "finance"
  | "compliance"
  | "support"
  | "risk"
  | "technical"
  | "auditor";

/**
 * Permissions that may ONLY ever belong to the Super Admin.
 *
 * These are the ones that can be used to grant more power — managing administrators, editing
 * roles, changing security configuration, editing system config. A role that holds any of them
 * can promote itself, so they are refused to every non-super role even if a future edit to
 * ROLE_PERMISSIONS mistakenly lists one. `adminPermissions.test.ts` asserts that, so the
 * mistake fails the suite rather than shipping.
 */
export const SUPER_ADMIN_ONLY_PERMISSIONS: readonly AdminPermission[] = [
  "admins.manage",
  "roles.manage",
  "security.manage",
  "system.config.manage",
] as const;

/**
 * Which permissions each role carries.
 *
 * Read-only roles are genuinely read-only: `auditor` holds every `.read` and nothing else, so
 * an auditor account cannot move money even by accident. That is the separation of duties the
 * role exists to express.
 */
export const ROLE_PERMISSIONS: Record<AdminRole, readonly AdminPermission[]> = {
  /*
   * The platform owner. Holds everything, including the four escalation permissions.
   *
   * Deliberately spread from the catalogue rather than listed: a permission added to
   * ADMIN_PERMISSIONS and forgotten here would otherwise be unreachable by the only account
   * that is supposed to be able to do everything, which turns a new feature into an outage.
   */
  super_admin: [...ADMIN_PERMISSIONS],

  /** Day-to-day operations: sees everything, moves nothing. */
  operations: [
    "customers.read",
    "customers.update",
    "transactions.read",
    "transactions.review",
    "refunds.read",
    "kyc.read",
    "cards.read",
    "providers.read",
    /*
     * Operations curates the storefront. This is the one thing in their list that WRITES, and it is
     * deliberate: renaming a bouquet, reordering the tiles, hiding a package a provider has withdrawn
     * and mapping a new one are day-to-day merchandising, not money movement. Nothing here can move
     * a naira — the price still comes from the provider at the moment of purchase.
     */
    "bills.catalogue.read",
    "bills.catalogue.manage",
    "settlements.read",
    "fees.read",
    "limits.read",
    "webhooks.read",
  ],

  /** Money: refunds, settlement, reconciliation, and the fee/limit configuration behind them. */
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
  ],

  /**
   * KYC/AML. Holds `kyc.tier.change` because raising a tier raises money limits — that is a
   * compliance decision, and it is the capability that was previously reachable by any admin.
   */
  compliance: [
    "customers.read",
    "customers.update",
    "transactions.read",
    "transactions.review",
    "kyc.read",
    "kyc.review",
    "kyc.tier.change",
    "fraud.review",
    "accounts.restrict",
    "accounts.unrestrict",
    "limits.read",
  ],

  /**
   * Tickets and chat. No raw PII beyond the customer record, and no money movement.
   *
   * Holds `email.inbound.read` because an unmatched customer email is a support problem — somebody
   * wrote in and nothing was created, and support is who notices. Deliberately does NOT hold
   * `email.campaigns.send`: reading what a customer sent and mailing the entire user base are
   * different jobs, and granting the first must not silently grant the second.
   */
  support: [
    "customers.read",
    "transactions.read",
    "refunds.read",
    "kyc.read",
    "cards.read",
    "email.inbound.read",
    "email.campaigns.read",
  ],

  /** Fraud/risk: can restrict an account and hold a transaction, cannot refund or reconcile. */
  risk: [
    "customers.read",
    "transactions.read",
    "transactions.review",
    "transactions.hold",
    "fraud.review",
    "accounts.restrict",
    "accounts.unrestrict",
    "limits.read",
  ],

  /** Integrations and provider plumbing. No customer money authority. */
  technical: [
    "providers.read",
    "providers.manage",
    /*
     * Read, not manage. Technical owns the provider integrations and needs to see how a product is
     * mapped when diagnosing a failed vend; curating the customer-facing catalogue is somebody
     * else's job.
     */
    "bills.catalogue.read",
    "webhooks.read",
    "webhooks.replay",
    "reconciliation.manage",
    "transactions.read",
  ],

  /** Read-only auditor: every read, nothing else. Derived so it cannot drift. */
  auditor: ADMIN_PERMISSIONS.filter((p) => p.endsWith(".read")),
};

/** The shape this module needs from a user row. Kept minimal so tests need no fixtures. */
export interface AdminRoleFlags {
  isAdmin?: boolean | null;
  isSuperAdmin?: boolean | null;
  isFinanceAdmin?: boolean | null;
  isComplianceAdmin?: boolean | null;
  isSupportAdmin?: boolean | null;
  isCardAdmin?: boolean | null;
}

/**
 * The roles a user row carries.
 *
 * `isAdmin` alone maps to NO role. That is deliberate and matches the tightening already made
 * to the support and card gates: a flag every administrator holds distinguishes nobody, so
 * treating it as a role would hand every admin the union of every permission it implied.
 * A bare `isAdmin` gets into the console and no further.
 */
export function rolesForUser(user: AdminRoleFlags | null | undefined): AdminRole[] {
  if (!user) return [];
  const roles: AdminRole[] = [];
  if (user.isSuperAdmin) roles.push("super_admin");
  if (user.isFinanceAdmin) roles.push("finance");
  if (user.isComplianceAdmin) roles.push("compliance");
  if (user.isSupportAdmin) roles.push("support");
  // Card administration is expressed through the card permissions rather than its own role.
  if (user.isCardAdmin) roles.push("technical");
  return roles;
}

/** Every permission a user holds, from the union of their roles. */
export function permissionsForUser(user: AdminRoleFlags | null | undefined): Set<AdminPermission> {
  const out = new Set<AdminPermission>();
  for (const role of rolesForUser(user)) {
    for (const p of ROLE_PERMISSIONS[role]) {
      // Escalation permissions are super-admin-only regardless of what the table says.
      if (role !== "super_admin" && SUPER_ADMIN_ONLY_PERMISSIONS.includes(p)) continue;
      out.add(p);
    }
  }
  return out;
}

/** The authorization question a route asks. */
export function hasPermission(
  user: AdminRoleFlags | null | undefined,
  permission: AdminPermission,
): boolean {
  return permissionsForUser(user).has(permission);
}

/** A card admin holds the card permissions on top of the technical bundle. */
export function cardPermissionsFor(user: AdminRoleFlags | null | undefined): AdminPermission[] {
  return user?.isCardAdmin || user?.isSuperAdmin ? ["cards.read", "cards.manage"] : [];
}

/* ────────────────────────────────────────────────────────────────────────────
 * Escalation guards.
 *
 * These answer "may this actor make this change to this target", which is a different
 * question from "does this actor hold a permission" — and it is the question every
 * privilege-escalation bug is a wrong answer to.
 * ──────────────────────────────────────────────────────────────────────────── */

export class PrivilegeEscalationError extends Error {
  readonly code = "PRIVILEGE_ESCALATION_REFUSED";
  constructor(message: string) {
    super(message);
    this.name = "PrivilegeEscalationError";
  }
}

/** The role/permission fields a request may attempt to change. */
export interface RoleChangeRequest {
  isAdmin?: boolean;
  isSuperAdmin?: boolean;
  isFinanceAdmin?: boolean;
  isComplianceAdmin?: boolean;
  isSupportAdmin?: boolean;
  isCardAdmin?: boolean;
}

/**
 * Refuse a role change that would escalate the actor's own privilege.
 *
 * Four refusals, each closing a distinct escalation:
 *
 *  1. **Self-mutation.** Nobody edits their own roles, ever — not even the Super Admin. An
 *     actor who can grant themselves a role does not need any of the other checks to be wrong.
 *     The Super Admin already holds everything, so this costs them nothing.
 *  2. **Creating a Super Admin** requires being one. Otherwise a finance admin who could set
 *     `isSuperAdmin` on a colleague has a two-step path to full authority.
 *  3. **Only a Super Admin may change roles at all** (`roles.manage` is super-only), so a role
 *     bundle can never be widened by someone who does not already hold everything.
 *  4. **Demoting a Super Admin** requires being one.
 *
 * Throws rather than returning false: a caller that forgets to check a boolean fails open, and
 * this is not a place to fail open.
 */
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

/**
 * Refuse the change that leaves the platform with no Super Admin.
 *
 * `remainingSuperAdmins` is the count EXCLUDING the target, supplied by the caller because
 * this module holds no database handle (which is also what makes it unit-testable). Demoting
 * or disabling the last one is unrecoverable without the `ADMIN_USER_ID` bootstrap identity,
 * and a platform whose only route back in is an environment variable is one bad deploy from
 * being locked out of its own admin console.
 */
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

/** Deleting/disabling an admin account uses the same last-Super-Admin rule. */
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

/** For diagnostics and the admin console: what does this account actually hold? */
export function describeAdminAuthority(user: AdminRoleFlags | null | undefined): {
  roles: AdminRole[];
  permissions: AdminPermission[];
} {
  return {
    roles: rolesForUser(user),
    permissions: [...permissionsForUser(user)].sort(),
  };
}
