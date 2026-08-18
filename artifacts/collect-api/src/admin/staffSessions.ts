/**
 * Staff sessions for the platform admin console.
 *
 * Deliberately a near-mirror of `src/auth/sessions.ts` rather than a
 * generalisation of it. Making one module serve both would mean a single function
 * whose isolation properties depend on which table it was passed, and the two
 * differ in ways that matter: a staff session has no business and no environment,
 * its second factor is mandatory for every role rather than for two of them, and
 * its lifetime is shorter. A shared abstraction would have to be parameterised on
 * all three, and the parameter that got defaulted wrong would be a security bug.
 *
 * WHAT IS SHARED IS THE PART WORTH SHARING: the token hashing, the TOTP
 * implementation, the password scheme and the lockout policy all come from the
 * existing modules. Only the table binding is new.
 *
 * TWO EXPIRY CLOCKS, AS FOR MERCHANTS
 *
 *   · idle     — renewed on use. Ends an abandoned browser session.
 *   · absolute — never renewed. Ends a session that has been continuously active,
 *                so a stolen cookie cannot be kept alive indefinitely by using it.
 *
 * Both windows are SHORTER than the merchant dashboard's (30 minutes and 8 hours,
 * against 2 and 12). This session can suspend a merchant.
 */
import { sql } from "drizzle-orm";
import type { CollectDatabase } from "../db/client.js";
import { hashToken, randomToken } from "../crypto/secrets.js";
import type { PlatformStaffActor } from "../rbac/permissions.js";
import { type StaffMatrix, type StaffPermission, type StaffRole, isStaffRole } from "../rbac/staffPermissions.js";

/** Distinct from the merchant dashboard's cookie and the consumer platform's. */
export const STAFF_SESSION_COOKIE_NAME = "pulse_collect_staff_session";

/** Renewed on use. */
export const STAFF_SESSION_IDLE_MS = 30 * 60 * 1000;

/** Never renewed. */
export const STAFF_SESSION_ABSOLUTE_MS = 8 * 60 * 60 * 1000;

export interface IssuedStaffSession {
  readonly token: string;
  readonly publicId: string;
  readonly expiresAt: Date;
  readonly absoluteExpiresAt: Date;
}

let sequence = 0;
function publicId(prefix: string): string {
  sequence += 1;
  return `${prefix}_${Date.now().toString(36)}${sequence.toString(36)}${randomToken(8)}`;
}

export interface CreateStaffSessionInput {
  readonly platformStaffId: number;
  readonly mfaSatisfied: boolean;
  readonly ip?: string | null;
  readonly userAgent?: string | null;
  readonly now?: Date;
}

/**
 * Mint a session.
 *
 * Only the SHA-256 hash of the token is stored. A database disclosure therefore
 * yields no usable session: the raw token exists only in the cookie and in the
 * response that set it.
 *
 * Written with the service role because `platform_staff_sessions` is a platform
 * table with every privilege revoked from the tenant role.
 */
export async function createStaffSession(
  db: CollectDatabase,
  input: CreateStaffSessionInput,
): Promise<IssuedStaffSession> {
  const now = input.now ?? new Date();
  const token = randomToken(32);
  const absoluteExpiresAt = new Date(now.getTime() + STAFF_SESSION_ABSOLUTE_MS);
  const idleExpiresAt = new Date(now.getTime() + STAFF_SESSION_IDLE_MS);
  // The idle clock can never exceed the absolute one; the table's CHECK enforces
  // the same thing, so a bug here is refused by the database rather than stored.
  const expiresAt = idleExpiresAt < absoluteExpiresAt ? idleExpiresAt : absoluteExpiresAt;
  const id = publicId("stfses");

  await db.withService(async ({ tx }) => {
    await tx.execute(sql`
      INSERT INTO collect.platform_staff_sessions
        (public_id, platform_staff_id, token_hash, mfa_satisfied, ip, user_agent,
         created_at, last_seen_at, expires_at, absolute_expires_at)
      VALUES (
        ${id}, ${input.platformStaffId}, ${hashToken(token)}, ${input.mfaSatisfied},
        ${input.ip ?? null}::inet, ${input.userAgent ?? null},
        ${now.toISOString()}::timestamptz, ${now.toISOString()}::timestamptz,
        ${expiresAt.toISOString()}::timestamptz, ${absoluteExpiresAt.toISOString()}::timestamptz
      )
    `);
  });

  return { token, publicId: id, expiresAt, absoluteExpiresAt };
}

export type StaffSessionFailure =
  | "missing"
  | "unknown"
  | "revoked"
  | "expired"
  | "staff_disabled"
  | "password_changed";

export interface StaffPrincipal {
  readonly sessionId: number;
  readonly sessionPublicId: string;
  readonly staffId: number;
  readonly staffPublicId: string;
  readonly email: string;
  readonly fullName: string;
  readonly role: StaffRole;
  readonly mfaSatisfied: boolean;
  readonly mfaEnrolled: boolean;
  readonly expiresAt: Date;
  readonly absoluteExpiresAt: Date;
}

export type StaffSessionResult =
  | { readonly ok: true; readonly principal: StaffPrincipal }
  | { readonly ok: false; readonly reason: StaffSessionFailure };

interface SessionRow {
  session_id: number;
  session_public_id: string;
  mfa_satisfied: boolean;
  revoked_at: string | null;
  expires_at: string;
  absolute_expires_at: string;
  session_created_at: string;
  staff_id: number;
  staff_public_id: string;
  email: string;
  full_name: string;
  role: string;
  status: string;
  mfa_enrolled_at: string | null;
  password_changed_at: string | null;
}

/**
 * Resolve a cookie value to a staff principal.
 *
 * The failure reasons are ordered from cheapest and least informative to most
 * specific, and every one of them collapses to the same 401 at the HTTP edge —
 * they are distinguished here so the audit trail can record *why* a session was
 * refused without the response disclosing it.
 *
 * `password_changed` is the important one: changing a password must end every
 * session that existed before it, or a compromised session survives the response
 * to the compromise.
 */
export async function verifyStaffSession(
  db: CollectDatabase,
  token: string | undefined,
  now: Date = new Date(),
): Promise<StaffSessionResult> {
  if (!token) return { ok: false, reason: "missing" };

  const rows = await db.withService(async ({ tx }) => {
    const result = await tx.execute(sql`
      SELECT s.id                  AS session_id,
             s.public_id           AS session_public_id,
             s.mfa_satisfied,
             s.revoked_at,
             s.expires_at,
             s.absolute_expires_at,
             s.created_at          AS session_created_at,
             p.id                  AS staff_id,
             p.public_id           AS staff_public_id,
             p.email,
             p.full_name,
             p.role::text          AS role,
             p.status::text        AS status,
             p.mfa_enrolled_at,
             p.password_changed_at
        FROM collect.platform_staff_sessions s
        JOIN collect.platform_staff p ON p.id = s.platform_staff_id
       WHERE s.token_hash = ${hashToken(token)}
       LIMIT 1
    `);
    return (result as unknown as { rows: SessionRow[] }).rows;
  });

  const row = rows[0];
  if (!row) return { ok: false, reason: "unknown" };
  if (row.revoked_at) return { ok: false, reason: "revoked" };

  const expiresAt = new Date(row.expires_at);
  const absoluteExpiresAt = new Date(row.absolute_expires_at);
  if (now >= expiresAt || now >= absoluteExpiresAt) return { ok: false, reason: "expired" };

  if (row.status !== "active") return { ok: false, reason: "staff_disabled" };

  if (row.password_changed_at) {
    const changedAt = new Date(row.password_changed_at);
    if (changedAt > new Date(row.session_created_at)) {
      return { ok: false, reason: "password_changed" };
    }
  }

  if (!isStaffRole(row.role)) {
    // The database holds a role the application does not know. Refusing is the
    // only safe answer: guessing a permission set for an unknown role would
    // either lock out a legitimate operator or invent authority.
    return { ok: false, reason: "unknown" };
  }

  return {
    ok: true,
    principal: {
      sessionId: row.session_id,
      sessionPublicId: row.session_public_id,
      staffId: row.staff_id,
      staffPublicId: row.staff_public_id,
      email: row.email,
      fullName: row.full_name,
      role: row.role,
      mfaSatisfied: row.mfa_satisfied,
      mfaEnrolled: row.mfa_enrolled_at !== null,
      expiresAt,
      absoluteExpiresAt,
    },
  };
}

/**
 * Build the actor a request is authorized as.
 *
 * The permission set is resolved here, once, from the matrix — rather than being
 * looked up per check — so that a single request cannot see two different answers
 * if the cache expires mid-flight.
 */
export function actorForStaff(principal: StaffPrincipal, matrix: StaffMatrix): PlatformStaffActor {
  const granted: ReadonlySet<StaffPermission> = principal.mfaSatisfied
    ? (matrix.get(principal.role) ?? new Set<StaffPermission>())
    : // An unsatisfied second factor holds nothing. Encoded here as well as in
      // `authorizeStaff` so that anything reading `actor.permissions` directly —
      // a future navigation endpoint, say — cannot accidentally reveal what the
      // role *would* hold once MFA is done.
      new Set<StaffPermission>();

  return {
    kind: "platform_staff",
    staffId: principal.staffId,
    staffPublicId: principal.staffPublicId,
    email: principal.email,
    role: principal.role,
    permissions: granted,
    mfaSatisfied: principal.mfaSatisfied,
  };
}

/**
 * Mark the second factor satisfied, ROTATING THE TOKEN.
 *
 * One UPDATE, so the old token stops working at the instant the new one starts.
 * Rotation is what defeats session fixation: a token fixed before authentication
 * completes would otherwise still be valid afterwards, and an attacker who
 * planted it would hold a fully authenticated session.
 */
export async function completeStaffMfa(
  db: CollectDatabase,
  sessionId: number,
  now: Date = new Date(),
): Promise<{ readonly token: string } | null> {
  const token = randomToken(32);
  const updated = await db.withService(async ({ tx }) => {
    const result = await tx.execute(sql`
      UPDATE collect.platform_staff_sessions
         SET mfa_satisfied = true,
             token_hash    = ${hashToken(token)},
             last_seen_at  = ${now.toISOString()}::timestamptz
       WHERE id = ${sessionId}
         AND revoked_at IS NULL
       RETURNING id
    `);
    return (result as unknown as { rows: unknown[] }).rows.length;
  });
  return updated === 1 ? { token } : null;
}

/**
 * Extend the idle clock, never past the absolute ceiling.
 *
 * `LEAST` is doing real work: without it, renewal would push `expires_at` beyond
 * `absolute_expires_at` and the table's CHECK constraint would reject the update,
 * turning a busy operator's session into a failing request at exactly the eight
 * hour mark.
 */
export async function touchStaffSession(
  db: CollectDatabase,
  sessionId: number,
  now: Date = new Date(),
): Promise<void> {
  await db.withService(async ({ tx }) => {
    await tx.execute(sql`
      UPDATE collect.platform_staff_sessions
         SET last_seen_at = ${now.toISOString()}::timestamptz,
             expires_at   = LEAST(
               ${new Date(now.getTime() + STAFF_SESSION_IDLE_MS).toISOString()}::timestamptz,
               absolute_expires_at
             )
       WHERE id = ${sessionId}
         AND revoked_at IS NULL
    `);
  });
}

export async function revokeStaffSession(
  db: CollectDatabase,
  sessionId: number,
  reason: string,
  now: Date = new Date(),
): Promise<void> {
  await db.withService(async ({ tx }) => {
    // Guarded on `revoked_at IS NULL` so a second logout is a no-op rather than
    // rewriting the reason and time of the first.
    await tx.execute(sql`
      UPDATE collect.platform_staff_sessions
         SET revoked_at = ${now.toISOString()}::timestamptz, revoked_reason = ${reason}
       WHERE id = ${sessionId} AND revoked_at IS NULL
    `);
  });
}

/**
 * End every session for a staff member.
 *
 * Used when an account is disabled or its password changes, and by the staff
 * administration screen. Returns the count so the caller can audit how many
 * sessions a suspension actually terminated.
 */
export async function revokeAllStaffSessions(
  db: CollectDatabase,
  platformStaffId: number,
  reason: string,
  now: Date = new Date(),
): Promise<number> {
  return db.withService(async ({ tx }) => {
    const result = await tx.execute(sql`
      UPDATE collect.platform_staff_sessions
         SET revoked_at = ${now.toISOString()}::timestamptz, revoked_reason = ${reason}
       WHERE platform_staff_id = ${platformStaffId} AND revoked_at IS NULL
       RETURNING id
    `);
    return (result as unknown as { rows: unknown[] }).rows.length;
  });
}
