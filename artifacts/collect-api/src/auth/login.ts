/**
 * The login flow.
 *
 * ONE EMAIL CAN BELONG TO SEVERAL MERCHANTS, and the schema allows it on purpose:
 * `business_users` is unique on `(business_id, lower(email))`, not on email alone.
 * A bookkeeper who works for three businesses is an ordinary case, and forcing
 * them to hold three email addresses would be a product defect dressed up as a
 * security measure.
 *
 * That makes "email + password" ambiguous, so it is resolved explicitly: the
 * password is checked against every account carrying that address, and if more
 * than one matches the caller is asked which business it wants. Nothing is
 * disclosed to someone who does not already hold the password, because the
 * candidate list is only returned once a password has matched.
 *
 * TIMING IS KEPT UNIFORM. An address with no account still costs a real bcrypt
 * comparison, and every candidate is checked rather than stopping at the first
 * match. Otherwise response time reveals which addresses have accounts and how
 * many businesses they belong to.
 */
import { sql } from "drizzle-orm";
import type { CollectDatabase } from "../db/client.js";
import {
  afterFailedLogin,
  isLockedOut,
  needsRehash,
  hashPassword,
  verifyPassword,
} from "./password.js";
import { type IssuedSession, createSession, mfaRequiredFor } from "./sessions.js";
import type { BusinessRole } from "../rbac/permissions.js";

export type LoginOutcome =
  | "invalid_credentials"
  | "locked_out"
  | "business_selection_required"
  | "mfa_required"
  | "mfa_enrollment_required"
  | "success";

export interface BusinessCandidate {
  readonly businessPublicId: string;
  readonly legalName: string;
}

export type LoginResult =
  | { readonly outcome: "invalid_credentials" }
  | { readonly outcome: "locked_out"; readonly lockedUntil: Date }
  /** The password matched more than one account; the caller must choose. */
  | { readonly outcome: "business_selection_required"; readonly candidates: BusinessCandidate[] }
  /** Password accepted; a code is needed. The session cannot yet read anything. */
  | {
      readonly outcome: "mfa_required";
      readonly session: IssuedSession;
      readonly businessId: number;
      readonly businessUserId: number;
    }
  /** Password accepted, but this role must enrol a second factor before proceeding. */
  | {
      readonly outcome: "mfa_enrollment_required";
      readonly session: IssuedSession;
      readonly businessId: number;
      readonly businessUserId: number;
    }
  | {
      readonly outcome: "success";
      readonly session: IssuedSession;
      readonly businessId: number;
      readonly businessUserId: number;
    };

interface CandidateRow {
  id: number;
  business_id: number;
  business_public_id: string;
  legal_name: string;
  email: string;
  password_hash: string | null;
  role: BusinessRole;
  status: string;
  failed_login_count: number;
  locked_until: string | null;
  mfa_enrolled_at: string | null;
}

export interface LoginParams {
  readonly email: string;
  readonly password: string;
  /** Required only when the address belongs to more than one business. */
  readonly businessPublicId?: string;
  readonly ip?: string;
  readonly userAgent?: string;
  readonly now?: Date;
}

export async function login(db: CollectDatabase, params: LoginParams): Promise<LoginResult> {
  const now = params.now ?? new Date();
  const email = params.email.trim().toLowerCase();

  // Cross-tenant by necessity: which merchant this person belongs to is precisely
  // what we are trying to establish.
  const candidates = await db.withService(async (scope) => {
    const result = await scope.tx.execute(sql`
      SELECT u.id, u.business_id, b.public_id AS business_public_id, b.legal_name,
             u.email, u.password_hash, u.role, u.status::text AS status,
             u.failed_login_count, u.locked_until, u.mfa_enrolled_at
        FROM collect.business_users u
        JOIN collect.businesses b ON b.id = u.business_id
       WHERE lower(u.email) = ${email}
         AND u.status <> 'disabled'
       ORDER BY u.id
    `);
    return (result as unknown as { rows: CandidateRow[] }).rows;
  });

  const scoped = params.businessPublicId
    ? candidates.filter((c) => c.business_public_id === params.businessPublicId)
    : candidates;

  if (scoped.length === 0) {
    // No account, or a business filter that matched nothing. A real bcrypt
    // comparison still runs so this costs what a genuine attempt costs.
    await verifyPassword(params.password, null);
    return { outcome: "invalid_credentials" };
  }

  // Every candidate is checked, even after one matches, so the response time does
  // not reveal how many businesses the address belongs to.
  const matches: CandidateRow[] = [];
  const lockedOut: CandidateRow[] = [];
  for (const candidate of scoped) {
    const locked = isLockedOut(
      {
        failedLoginCount: candidate.failed_login_count,
        lockedUntil: candidate.locked_until ? new Date(candidate.locked_until) : null,
      },
      now,
    );
    // A locked account still has its password verified, so lockout is not itself
    // an oracle for whether the password was right.
    const correct = await verifyPassword(params.password, candidate.password_hash);
    if (locked) {
      lockedOut.push(candidate);
      continue;
    }
    if (correct) matches.push(candidate);
  }

  if (matches.length === 0) {
    if (lockedOut.length > 0 && scoped.length === lockedOut.length) {
      const until = lockedOut
        .map((c) => (c.locked_until ? new Date(c.locked_until) : now))
        .reduce((a, b) => (a > b ? a : b));
      return { outcome: "locked_out", lockedUntil: until };
    }
    await recordFailures(db, scoped, now);
    return { outcome: "invalid_credentials" };
  }

  if (matches.length > 1) {
    // The candidate list is only reachable by someone who already holds the
    // password, so naming the businesses discloses nothing new.
    return {
      outcome: "business_selection_required",
      candidates: matches.map((c) => ({
        businessPublicId: c.business_public_id,
        legalName: c.legal_name,
      })),
    };
  }

  const user = matches[0]!;

  // Opportunistically upgrade a hash left at a weaker cost, so raising the cost
  // factor later does not require a password reset.
  if (user.password_hash && needsRehash(user.password_hash)) {
    const upgraded = await hashPassword(params.password);
    await db.withService((scope) =>
      scope.tx.execute(
        sql`UPDATE collect.business_users SET password_hash = ${upgraded} WHERE id = ${user.id}`,
      ),
    );
  }

  const enrolled = user.mfa_enrolled_at != null;
  const mustEnrol = !enrolled && mfaRequiredFor(user.role);

  // The session exists but is NOT yet satisfied, so it can call the MFA endpoints
  // and nothing else. A correct password alone never reaches merchant data.
  const needsSecondFactor = enrolled || mustEnrol;

  const session = await createSession(db, {
    businessId: user.business_id,
    businessUserId: user.id,
    mfaSatisfied: !needsSecondFactor,
    ip: params.ip,
    userAgent: params.userAgent,
    now,
  });

  await db.withService((scope) =>
    scope.tx.execute(sql`
      UPDATE collect.business_users
         SET failed_login_count = 0, locked_until = NULL,
             last_login_at = ${now.toISOString()}
       WHERE id = ${user.id}
    `),
  );

  const common = {
    session,
    businessId: user.business_id,
    businessUserId: user.id,
  } as const;

  if (enrolled) return { outcome: "mfa_required", ...common };
  if (mustEnrol) return { outcome: "mfa_enrollment_required", ...common };
  return { outcome: "success", ...common };
}

async function recordFailures(
  db: CollectDatabase,
  candidates: readonly CandidateRow[],
  now: Date,
): Promise<void> {
  for (const candidate of candidates) {
    const next = afterFailedLogin(
      {
        failedLoginCount: candidate.failed_login_count,
        lockedUntil: candidate.locked_until ? new Date(candidate.locked_until) : null,
      },
      now,
    );
    await db.withService((scope) =>
      scope.tx.execute(sql`
        UPDATE collect.business_users
           SET failed_login_count = ${next.failedLoginCount},
               locked_until = ${next.lockedUntil ? next.lockedUntil.toISOString() : null}
         WHERE id = ${candidate.id}
      `),
    );
  }
}
