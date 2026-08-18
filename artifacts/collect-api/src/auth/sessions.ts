/**
 * Dashboard sessions.
 *
 * COOKIE NAME IS DISTINCT FROM EVERY CONSUMER COOKIE. The consumer platform uses
 * `pulse_user_session` and `pulse_admin_session`; this is `pulse_collect_session`.
 * Collect is a separately deployed application on its own domain, and a shared
 * name would let one product's cookie be presented to the other's endpoints.
 *
 * TWO EXPIRY CLOCKS, NOT ONE
 *
 *   `expires_at` is idle timeout, extended as the session is used.
 *   `absolute_expires_at` is a ceiling that renewal cannot move.
 *
 *   With only an idle timeout an actively-used session lives forever, and so does
 *   a stolen token as long as the thief keeps using it. The absolute ceiling puts
 *   a bound on that without logging out someone who is mid-task.
 *
 * THE TOKEN IS ROTATED WHEN PRIVILEGE CHANGES
 *
 *   Completing the second factor issues a NEW token and retires the old one. A
 *   session identifier that survives an elevation of privilege is a session
 *   fixation vulnerability: an attacker who can plant a known pre-authentication
 *   token in a victim's browser then holds a fully-authenticated session once the
 *   victim signs in. Rotating breaks that.
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import { hashToken, randomToken } from "../crypto/secrets.js";
import type { CollectDatabase } from "../db/client.js";
import { newPublicId } from "../db/ids.js";
import { businessSessions } from "../db/schema/index.js";
import type { DataEnvironment } from "../config/env.js";
import type { BusinessRole, BusinessUserActor } from "../rbac/permissions.js";

export const SESSION_COOKIE_NAME = "pulse_collect_session";

/** Idle timeout. Short enough for a financial dashboard on a shared machine. */
export const SESSION_IDLE_MS = 2 * 60 * 60 * 1000;

/** Ceiling that renewal cannot move, so no session outlives a working day. */
export const SESSION_ABSOLUTE_MS = 12 * 60 * 60 * 1000;

export interface SessionPrincipal {
  readonly sessionId: number;
  readonly sessionPublicId: string;
  readonly businessId: number;
  readonly businessUserId: number;
  readonly role: BusinessRole;
  readonly email: string;
  readonly mfaSatisfied: boolean;
  readonly mfaEnrolled: boolean;
  readonly liveEnabled: boolean;
}

export interface IssuedSession {
  /** Returned once, to be set as a cookie. Only its hash is stored. */
  readonly token: string;
  readonly publicId: string;
  readonly expiresAt: Date;
  readonly absoluteExpiresAt: Date;
}

export type SessionFailure =
  | "missing"
  | "unknown"
  | "revoked"
  | "expired"
  | "user_disabled"
  | "password_changed";

export type SessionResult =
  | { readonly ok: true; readonly principal: SessionPrincipal }
  | { readonly ok: false; readonly reason: SessionFailure };

export async function createSession(
  db: CollectDatabase,
  params: {
    readonly businessId: number;
    readonly businessUserId: number;
    readonly mfaSatisfied: boolean;
    readonly ip?: string;
    readonly userAgent?: string;
    readonly now?: Date;
  },
): Promise<IssuedSession> {
  const now = params.now ?? new Date();
  const token = randomToken(32);
  const publicId = newPublicId("businessUser").replace("usr_", "ses_");
  const expiresAt = new Date(now.getTime() + SESSION_IDLE_MS);
  const absoluteExpiresAt = new Date(now.getTime() + SESSION_ABSOLUTE_MS);

  // Sessions are written with the service scope because they are not
  // environment-specific: the same person administers both sandbox and live, and
  // the session table carries no environment column.
  await db.withService((scope) =>
    scope.tx.insert(businessSessions).values({
      publicId,
      businessId: params.businessId,
      businessUserId: params.businessUserId,
      tokenHash: hashToken(token),
      mfaSatisfied: params.mfaSatisfied,
      ip: params.ip ?? null,
      userAgent: params.userAgent ?? null,
      createdAt: now,
      lastSeenAt: now,
      expiresAt,
      absoluteExpiresAt,
    }),
  );

  return { token, publicId, expiresAt, absoluteExpiresAt };
}

interface SessionRow {
  id: number;
  public_id: string;
  business_id: number;
  business_user_id: number;
  mfa_satisfied: boolean;
  created_at: string;
  expires_at: string;
  absolute_expires_at: string;
  revoked_at: string | null;
  email: string;
  role: BusinessRole;
  status: string;
  mfa_enrolled_at: string | null;
  password_changed_at: string | null;
  live_enabled: boolean;
}

export async function verifySession(
  db: CollectDatabase,
  token: string | null | undefined,
  now: Date = new Date(),
): Promise<SessionResult> {
  if (!token) return { ok: false, reason: "missing" };

  const row = await db.withService(async (scope) => {
    const result = await scope.tx.execute(sql`
      SELECT s.id, s.public_id, s.business_id, s.business_user_id, s.mfa_satisfied,
             s.created_at, s.expires_at, s.absolute_expires_at, s.revoked_at,
             u.email, u.role, u.status::text AS status, u.mfa_enrolled_at,
             u.password_changed_at, b.live_enabled
        FROM collect.business_sessions s
        JOIN collect.business_users u ON u.id = s.business_user_id
        JOIN collect.businesses b ON b.id = s.business_id
       WHERE s.token_hash = ${hashToken(token)}
       LIMIT 1
    `);
    return (result as unknown as { rows: SessionRow[] }).rows[0] ?? null;
  });

  if (!row) return { ok: false, reason: "unknown" };
  if (row.revoked_at) return { ok: false, reason: "revoked" };

  if (
    new Date(row.expires_at).getTime() <= now.getTime() ||
    new Date(row.absolute_expires_at).getTime() <= now.getTime()
  ) {
    return { ok: false, reason: "expired" };
  }

  // A disabled member loses access immediately, without waiting for their session
  // to lapse. This is the path that matters when someone leaves a company.
  if (row.status === "disabled") return { ok: false, reason: "user_disabled" };

  /*
   * A password change retires every session issued before it.
   *
   * Otherwise changing a password after a suspected compromise accomplishes
   * nothing: the attacker's existing session keeps working. Comparing against
   * the session's creation time is what makes the change effective.
   */
  if (
    row.password_changed_at &&
    new Date(row.password_changed_at).getTime() > new Date(row.created_at).getTime()
  ) {
    return { ok: false, reason: "password_changed" };
  }

  return {
    ok: true,
    principal: {
      sessionId: row.id,
      sessionPublicId: row.public_id,
      businessId: row.business_id,
      businessUserId: row.business_user_id,
      role: row.role,
      email: row.email,
      mfaSatisfied: row.mfa_satisfied,
      mfaEnrolled: row.mfa_enrolled_at != null,
      liveEnabled: row.live_enabled,
    },
  };
}

/**
 * Complete the second factor, rotating the token.
 *
 * Returns a new token that must replace the cookie. The old one stops working
 * immediately.
 */
export async function completeMfa(
  db: CollectDatabase,
  params: { readonly sessionId: number; readonly now?: Date },
): Promise<{ readonly token: string } | null> {
  const now = params.now ?? new Date();
  const token = randomToken(32);

  const updated = await db.withService(async (scope) => {
    // Rotating the hash and setting the flag in one statement means there is no
    // instant at which the old token is valid with elevated privilege.
    const rows = await scope.tx
      .update(businessSessions)
      .set({ tokenHash: hashToken(token), mfaSatisfied: true, lastSeenAt: now })
      .where(and(eq(businessSessions.id, params.sessionId), isNull(businessSessions.revokedAt)))
      .returning({ id: businessSessions.id });
    return rows.length > 0;
  });

  return updated ? { token } : null;
}

/** Extend the idle clock, never past the absolute ceiling. */
export async function touchSession(
  db: CollectDatabase,
  sessionId: number,
  now: Date = new Date(),
): Promise<void> {
  await db.withService((scope) =>
    scope.tx.execute(sql`
      UPDATE collect.business_sessions
         SET last_seen_at = ${now.toISOString()},
             -- LEAST keeps the ceiling authoritative: renewal can never push the
             -- idle expiry past the absolute one.
             expires_at = LEAST(
               ${new Date(now.getTime() + SESSION_IDLE_MS).toISOString()}::timestamptz,
               absolute_expires_at
             )
       WHERE id = ${sessionId} AND revoked_at IS NULL
    `),
  );
}

export async function revokeSession(
  db: CollectDatabase,
  sessionId: number,
  reason: string,
): Promise<void> {
  await db.withService((scope) =>
    scope.tx
      .update(businessSessions)
      .set({ revokedAt: new Date(), revokedReason: reason })
      .where(and(eq(businessSessions.id, sessionId), isNull(businessSessions.revokedAt))),
  );
}

/** Revoke every live session for a user: password change, disablement, MFA reset. */
export async function revokeAllSessionsForUser(
  db: CollectDatabase,
  businessUserId: number,
  reason: string,
): Promise<number> {
  return db.withService(async (scope) => {
    const rows = await scope.tx
      .update(businessSessions)
      .set({ revokedAt: new Date(), revokedReason: reason })
      .where(
        and(
          eq(businessSessions.businessUserId, businessUserId),
          isNull(businessSessions.revokedAt),
        ),
      )
      .returning({ id: businessSessions.id });
    return rows.length;
  });
}

/**
 * Build an actor for a request, given the environment the user is viewing.
 *
 * The environment is NOT a property of the session. A dashboard user toggles
 * between sandbox and live, so it is chosen per request — and `production` is
 * refused unless the business is actually enabled for live access, which stops a
 * toggle in the UI from being the thing that grants it.
 */
export function actorFor(
  principal: SessionPrincipal,
  environment: DataEnvironment,
): BusinessUserActor {
  if (environment === "production" && !principal.liveEnabled) {
    throw new Error(
      "This business is not enabled for live access, so a production actor cannot be built. " +
        "Complete verification first.",
    );
  }
  return {
    kind: "business_user",
    businessId: principal.businessId,
    businessUserId: principal.businessUserId,
    role: principal.role,
    environment,
    mfaSatisfied: principal.mfaSatisfied,
  };
}

/**
 * Roles for which the second factor is mandatory.
 *
 * An owner can redirect where the money settles and delete the business; finance
 * can move it. Those two accounts are worth protecting with more than a password,
 * regardless of what the user would prefer.
 */
const MFA_MANDATORY_ROLES: ReadonlySet<BusinessRole> = new Set<BusinessRole>(["owner", "finance"]);

export function mfaRequiredFor(role: BusinessRole): boolean {
  return MFA_MANDATORY_ROLES.has(role);
}
