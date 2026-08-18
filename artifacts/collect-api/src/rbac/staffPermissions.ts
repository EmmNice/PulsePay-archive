/**
 * Authorization for PulsePay staff operating the admin console.
 *
 * A SEPARATE vocabulary from `permissions.ts`, and the separation is structural
 * rather than stylistic. `collect.role_permissions` is keyed on `business_role`
 * and `loadRoleMatrix` throws on any role it does not recognise, so adding a
 * staff role there would break every merchant request in the system. Staff get
 * their own enum, their own table and their own loader.
 *
 * THE TWO VOCABULARIES MUST NOT INTERSECT
 *
 * Every staff permission is namespaced `admin:`, asserted in migration 0006 and
 * again in this module's tests. If a string could belong to both sets, a request
 * checked against the wrong matrix could be allowed by the right answer to the
 * wrong question — the kind of bug that is invisible in review because each half
 * looks correct.
 *
 * WHAT IS DELIBERATELY NOT HERE
 *
 * There is no `admin:payments:write`, no `admin:transactions:write` and no
 * permission that would let staff move money or force a payment outcome. That is
 * not an omission to be filled in later: the payment state machine grants
 * `admin_action` no edge into `succeeded`/`successful`, in TypeScript and
 * independently in the database (migration 0005). A permission for an action the
 * engine refuses to perform would be a promise the system cannot keep.
 */
import { eq } from "drizzle-orm";
import type { CollectDatabase } from "../db/client.js";
import * as schema from "../db/schema/index.js";

// ---------------------------------------------------------------------------
// Roles
// ---------------------------------------------------------------------------

/** Mirrors the `collect.platform_staff_role` enum. */
export const STAFF_ROLES = [
  "super_admin",
  "operations",
  "support",
  "finance",
  "technical",
  "compliance",
] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

const STAFF_ROLE_SET: ReadonlySet<string> = new Set(STAFF_ROLES);

export function isStaffRole(value: unknown): value is StaffRole {
  return typeof value === "string" && STAFF_ROLE_SET.has(value);
}

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

/**
 * Every admin permission, as a closed union.
 *
 * Closed so that a new admin capability cannot ship without someone adding it
 * here and deciding which roles hold it — and so a typo in a route declaration
 * is a compile error rather than a permission that no role has and therefore an
 * endpoint nobody can reach.
 */
export const STAFF_PERMISSIONS = [
  // Overview
  "admin:dashboard:read",
  // Merchants
  "admin:merchants:read",
  "admin:merchants:write",
  "admin:merchants:verify",
  // Money, read-only — see the module header for why there is no write here
  "admin:transactions:read",
  "admin:payments:read",
  "admin:customers:read",
  "admin:settlements:read",
  // Reconciliation: reading findings, and resolving them (which annotates state,
  // never a financial figure)
  "admin:reconciliation:read",
  "admin:reconciliation:write",
  // Fees
  "admin:fees:read",
  "admin:fees:write",
  // Integration
  "admin:webhooks:read",
  "admin:webhooks:retry",
  "admin:provider:read",
  "admin:api:read",
  // Platform configuration: currency and provider capability enablement
  "admin:config:read",
  "admin:config:write",
  // Oversight
  "admin:compliance:read",
  "admin:audit:read",
  // Staff administration
  "admin:staff:read",
  "admin:staff:write",
] as const;
export type StaffPermission = (typeof STAFF_PERMISSIONS)[number];

const STAFF_PERMISSION_SET: ReadonlySet<string> = new Set(STAFF_PERMISSIONS);

export function isStaffPermission(value: unknown): value is StaffPermission {
  return typeof value === "string" && STAFF_PERMISSION_SET.has(value);
}

/**
 * What a session may do before its second factor is satisfied.
 *
 * Exactly three things: enrol, confirm, or leave. MFA is mandatory for every
 * staff role — unlike merchant users, where it is mandatory only for `owner` and
 * `finance` — because this console can suspend a merchant, and a threshold that
 * lets a `support` password alone reach production merchant data is too low for
 * that.
 */
export const STAFF_MFA_PENDING_ACTIONS = [
  "staff_session:enrol_mfa",
  "staff_session:complete_mfa",
  "staff_session:end",
] as const;

// ---------------------------------------------------------------------------
// The matrix
// ---------------------------------------------------------------------------

export type StaffMatrix = ReadonlyMap<StaffRole, ReadonlySet<StaffPermission>>;

const CACHE_TTL_MS = 60_000;

let cached: { matrix: StaffMatrix; loadedAt: number } | null = null;

/** Drop the cache. For tests, and for a future staff-permission admin screen. */
export function invalidateStaffMatrix(): void {
  cached = null;
}

/**
 * Load the matrix from `collect.platform_staff_role_permissions`.
 *
 * Read with the service role because the tenant role has every privilege revoked
 * on the table. Cached briefly: this is consulted on every admin request and the
 * matrix changes about never, but a cache with no expiry would mean a permission
 * revocation needed a restart to take effect.
 *
 * Throws on an unrecognised role or permission string, exactly as
 * `loadRoleMatrix` does. Drift between this file and the seeded table is a
 * security question — a permission the database grants and the code does not
 * know about is a permission nobody reviewed — so it fails loudly rather than
 * being skipped.
 */
export async function loadStaffMatrix(db: CollectDatabase): Promise<StaffMatrix> {
  const now = Date.now();
  if (cached && now - cached.loadedAt < CACHE_TTL_MS) return cached.matrix;

  const rows = await db.withService(async ({ tx }) =>
    tx
      .select({
        role: schema.platformStaffRolePermissions.role,
        permission: schema.platformStaffRolePermissions.permission,
      })
      .from(schema.platformStaffRolePermissions),
  );

  const matrix = new Map<StaffRole, Set<StaffPermission>>();
  for (const role of STAFF_ROLES) matrix.set(role, new Set());

  for (const row of rows) {
    if (!isStaffRole(row.role)) {
      throw new Error(
        `platform_staff_role_permissions contains role "${String(row.role)}", which the ` +
          `application does not recognise. Code and database have drifted.`,
      );
    }
    if (!isStaffPermission(row.permission)) {
      throw new Error(
        `platform_staff_role_permissions grants "${row.permission}" to ${row.role}, which is ` +
          `not a known staff permission. Code and database have drifted.`,
      );
    }
    matrix.get(row.role)?.add(row.permission);
  }

  const resolved: StaffMatrix = matrix;
  cached = { matrix: resolved, loadedAt: now };
  return resolved;
}

/** The permissions a role holds, for rendering the console's navigation. */
export async function staffPermissionsFor(
  db: CollectDatabase,
  role: StaffRole,
): Promise<readonly StaffPermission[]> {
  const matrix = await loadStaffMatrix(db);
  return [...(matrix.get(role) ?? [])].sort();
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

export type StaffAuthorizationFailure =
  | "not_staff"
  | "mfa_required"
  | "insufficient_role"
  | "account_not_active";

export type StaffDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: StaffAuthorizationFailure; readonly message: string };

/**
 * May this staff member take this action?
 *
 * A pure function over an already-authenticated actor and an already-loaded
 * matrix, so it is exhaustively testable without a database — and so the
 * decision cannot depend on anything a request supplied.
 *
 * Order matters. MFA is checked before the matrix, so a half-authenticated
 * session is denied every permission regardless of how privileged its role is;
 * a `super_admin` who has typed a correct password and nothing else holds
 * nothing.
 */
export function authorizeStaff(
  actor: { readonly role: StaffRole; readonly permissions: ReadonlySet<StaffPermission>; readonly mfaSatisfied: boolean },
  permission: StaffPermission,
): StaffDecision {
  if (!actor.mfaSatisfied) {
    return {
      allowed: false,
      reason: "mfa_required",
      message: "This session has not completed its second factor.",
    };
  }
  if (!actor.permissions.has(permission)) {
    return {
      allowed: false,
      reason: "insufficient_role",
      message: `The ${actor.role} role does not hold ${permission}.`,
    };
  }
  return { allowed: true };
}
