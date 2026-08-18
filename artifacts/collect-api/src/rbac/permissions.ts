/**
 * Authorization.
 *
 * ONE VOCABULARY FOR TWO KINDS OF CALLER
 *
 *   A dashboard user's rights come from their role; a server integration's come
 *   from the scopes on its API key. Both are expressed in the same
 *   `resource:action` strings, so there is a single answer to "may this caller do
 *   X" rather than two parallel systems that drift. `payments:write` means the
 *   same thing whichever side of the product asks.
 *
 * THE MATRIX LIVES IN THE DATABASE
 *
 *   `collect.role_permissions` is the source of truth, seeded in migration 0001.
 *   Keeping it there rather than in a constant means a change is a migration with
 *   an audit trail, and the merchant dashboard and the platform admin panel — two
 *   separately deployed applications — cannot disagree about what a `finance`
 *   user may do. The TypeScript union below is checked against the seeded rows by
 *   a test, so the two cannot drift.
 *
 * READ WITH THE SERVICE ROLE, NOT THE TENANT ROLE
 *
 *   `role_permissions` is platform configuration, identical for every merchant,
 *   and the tenant role has had its privileges on it revoked. Reading it under a
 *   tenant scope raises a privilege error rather than returning an empty set,
 *   which is deliberate: an empty permission set would look like "this role can do
 *   nothing" and be debugged as an authorization bug instead of a wiring one.
 */
import { sql } from "drizzle-orm";
import type { CollectDatabase } from "../db/client.js";

export const BUSINESS_ROLES = [
  "owner",
  "admin",
  "developer",
  "finance",
  "support",
  "viewer",
] as const;
export type BusinessRole = (typeof BUSINESS_ROLES)[number];

/**
 * Every permission the system recognises.
 *
 * A closed union so a typo is a compile error rather than a silently-denied
 * request — the most confusing possible failure, because it looks like a
 * legitimate authorization decision.
 */
export const PERMISSIONS = [
  "payments:read",
  "payments:write",
  "refunds:read",
  "refunds:write",
  "settlements:read",
  "payouts:read",
  "payouts:write",
  "customers:read",
  "customers:write",
  "payment_links:read",
  "payment_links:write",
  "api_keys:read",
  "api_keys:write",
  "webhooks:read",
  "webhooks:write",
  "team:read",
  "team:write",
  "kyb:read",
  "kyb:write",
  "api_logs:read",
  "bank_details:write",
  "business:delete",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

/**
 * Which permissions an API key may carry.
 *
 * Narrower than the dashboard set, on purpose. Managing team members, changing
 * settlement bank details or deleting a business are decisions a human makes
 * while authenticated with a second factor — not things a long-lived server
 * credential should be able to do at all. A leaked secret key must not be able to
 * add itself a colleague or redirect where the money goes.
 */
export const API_KEY_SCOPES = [
  "payments:read",
  "payments:write",
  "refunds:read",
  "refunds:write",
  "settlements:read",
  "payouts:read",
  "payouts:write",
  "customers:read",
  "customers:write",
  "payment_links:read",
  "payment_links:write",
  "webhooks:read",
  "webhooks:write",
] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

const API_KEY_SCOPE_SET: ReadonlySet<string> = new Set(API_KEY_SCOPES);
const PERMISSION_SET: ReadonlySet<string> = new Set(PERMISSIONS);

export function isPermission(value: unknown): value is Permission {
  return typeof value === "string" && PERMISSION_SET.has(value);
}

export function isApiKeyScope(value: unknown): value is ApiKeyScope {
  return typeof value === "string" && API_KEY_SCOPE_SET.has(value);
}

/**
 * Actions a session may take before its second factor is satisfied.
 *
 * Everything else is denied. A correct password alone must never reach merchant
 * data, so the half-authenticated session can do exactly two things: finish
 * authenticating, or give up.
 */
export const MFA_PENDING_ACTIONS = ["session:complete_mfa", "session:end"] as const;
export type MfaPendingAction = (typeof MFA_PENDING_ACTIONS)[number];

// ---------------------------------------------------------------------------
// Actors
// ---------------------------------------------------------------------------

export interface BusinessUserActor {
  readonly kind: "business_user";
  readonly businessId: number;
  readonly businessUserId: number;
  readonly role: BusinessRole;
  readonly environment: "sandbox" | "production";
  /** False until the second factor has been satisfied for this session. */
  readonly mfaSatisfied: boolean;
}

export interface ApiKeyActor {
  readonly kind: "api_key";
  readonly businessId: number;
  readonly apiKeyId: number;
  readonly scopes: readonly string[];
  readonly environment: "sandbox" | "production";
}

export type Actor = BusinessUserActor | ApiKeyActor;

export class AuthorizationError extends Error {
  override readonly name = "AuthorizationError";
  constructor(
    message: string,
    readonly reason: "mfa_required" | "insufficient_role" | "insufficient_scope",
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// The matrix
// ---------------------------------------------------------------------------

export type RoleMatrix = ReadonlyMap<BusinessRole, ReadonlySet<Permission>>;

interface CachedMatrix {
  readonly matrix: RoleMatrix;
  readonly loadedAt: number;
}

let cache: CachedMatrix | null = null;

/**
 * Cached for a minute.
 *
 * The matrix changes only by migration or a deliberate platform action, so
 * re-reading it on every request would be pure overhead on the authorization
 * path. A short TTL means a change takes effect without a deploy, and
 * `invalidateRoleMatrix` makes it immediate when we are the one changing it.
 */
const CACHE_TTL_MS = 60_000;

export function invalidateRoleMatrix(): void {
  cache = null;
}

export async function loadRoleMatrix(
  db: CollectDatabase,
  now: number = Date.now(),
): Promise<RoleMatrix> {
  if (cache && now - cache.loadedAt < CACHE_TTL_MS) return cache.matrix;

  const rows = await db.withService(async (scope) => {
    const result = await scope.tx.execute(
      sql`SELECT role::text AS role, permission FROM collect.role_permissions`,
    );
    return (result as unknown as { rows: { role: string; permission: string }[] }).rows;
  });

  const matrix = new Map<BusinessRole, Set<Permission>>();
  for (const role of BUSINESS_ROLES) matrix.set(role, new Set());

  for (const row of rows) {
    const bucket = matrix.get(row.role as BusinessRole);
    if (!bucket) {
      throw new Error(
        `role_permissions contains role "${row.role}", which is not a known BusinessRole. ` +
          `The database and the application disagree about the role set.`,
      );
    }
    if (!isPermission(row.permission)) {
      // A permission the code does not know about can never be checked, so it
      // grants nothing while looking as though it grants something.
      throw new Error(
        `role_permissions contains permission "${row.permission}", which the application ` +
          `does not recognise. Add it to PERMISSIONS or remove the row.`,
      );
    }
    bucket.add(row.permission);
  }

  cache = { matrix, loadedAt: now };
  return matrix;
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

/** Whether a half-authenticated session may take this action. */
export function canWhileMfaPending(action: string): action is MfaPendingAction {
  return (MFA_PENDING_ACTIONS as readonly string[]).includes(action);
}

/**
 * The authorization decision.
 *
 * Returns a reason on denial rather than a bare false, because the three causes
 * need different handling: `mfa_required` prompts the user to finish signing in,
 * `insufficient_role` is a genuine denial worth showing, and
 * `insufficient_scope` should tell an integrator exactly which scope to add.
 */
export function authorize(
  actor: Actor,
  permission: Permission,
  matrix: RoleMatrix,
): { readonly allowed: true } | { readonly allowed: false; readonly error: AuthorizationError } {
  if (actor.kind === "business_user") {
    if (!actor.mfaSatisfied) {
      return {
        allowed: false,
        error: new AuthorizationError(
          "This session has not completed two-factor authentication.",
          "mfa_required",
        ),
      };
    }
    const granted = matrix.get(actor.role);
    if (!granted?.has(permission)) {
      return {
        allowed: false,
        error: new AuthorizationError(
          `The ${actor.role} role does not have ${permission}.`,
          "insufficient_role",
        ),
      };
    }
    return { allowed: true };
  }

  // An API key can only ever hold a scope from the narrower set, so a key
  // carrying `team:write` — however it got there — grants nothing.
  if (!isApiKeyScope(permission)) {
    return {
      allowed: false,
      error: new AuthorizationError(
        `${permission} cannot be granted to an API key. It requires a signed-in user.`,
        "insufficient_scope",
      ),
    };
  }
  if (!actor.scopes.includes(permission)) {
    return {
      allowed: false,
      error: new AuthorizationError(
        `This API key does not have the ${permission} scope.`,
        "insufficient_scope",
      ),
    };
  }
  return { allowed: true };
}

/** Throwing form, for use at the edge of a handler. */
export function assertAuthorized(actor: Actor, permission: Permission, matrix: RoleMatrix): void {
  const decision = authorize(actor, permission, matrix);
  if (!decision.allowed) throw decision.error;
}

/** Every permission an actor holds. For rendering a UI, never for enforcement. */
export function effectivePermissions(actor: Actor, matrix: RoleMatrix): Permission[] {
  if (actor.kind === "business_user") {
    if (!actor.mfaSatisfied) return [];
    return [...(matrix.get(actor.role) ?? [])].sort();
  }
  return PERMISSIONS.filter(
    (permission) => isApiKeyScope(permission) && actor.scopes.includes(permission),
  ).sort();
}
