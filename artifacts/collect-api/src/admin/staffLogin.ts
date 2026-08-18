/**
 * Staff login, and staff provisioning.
 *
 * SIMPLER THAN THE MERCHANT FLOW, on purpose. A merchant email can belong to
 * several businesses, so merchant login has to resolve an ambiguity and may ask
 * the caller which business it meant. A staff email identifies exactly one staff
 * member — `platform_staff` is unique on `lower(email)` — so there is no
 * ambiguity to resolve and no candidate list to disclose.
 *
 * TIMING IS KEPT UNIFORM. An address with no account still costs a real bcrypt
 * comparison, because a fast "no" would tell an attacker which addresses belong to
 * PulsePay staff — a list worth having before attempting anything else.
 *
 * MFA IS NOT OPTIONAL. A correct password yields a session whose `mfa_satisfied`
 * is false, and such a session holds no permission at all. A staff member who has
 * never enrolled gets `mfa_enrollment_required` and must enrol before the console
 * will show them anything.
 */
import { sql } from "drizzle-orm";
import type { CollectDatabase } from "../db/client.js";
import {
  LOCKOUT_DURATION_MS,
  MAX_FAILED_LOGINS,
  checkPassword,
  hashPassword,
  isLockedOut,
  verifyPassword,
} from "../auth/password.js";
import { type IssuedStaffSession, createStaffSession } from "./staffSessions.js";
import { type StaffRole, isStaffRole } from "../rbac/staffPermissions.js";

export type StaffLoginOutcome =
  | "invalid_credentials"
  | "locked_out"
  | "account_disabled"
  | "mfa_enrollment_required"
  | "mfa_required";

export type StaffLoginResult =
  | { readonly outcome: "invalid_credentials" }
  | { readonly outcome: "locked_out"; readonly lockedUntil: Date }
  | { readonly outcome: "account_disabled" }
  /** Password accepted; a second factor must be enrolled before anything else. */
  | {
      readonly outcome: "mfa_enrollment_required";
      readonly session: IssuedStaffSession;
      readonly staffId: number;
      readonly staffPublicId: string;
      readonly role: StaffRole;
    }
  /** Password accepted; a code is needed. The session can read nothing yet. */
  | {
      readonly outcome: "mfa_required";
      readonly session: IssuedStaffSession;
      readonly staffId: number;
      readonly staffPublicId: string;
      readonly role: StaffRole;
    };

interface StaffRow {
  id: number;
  public_id: string;
  email: string;
  password_hash: string | null;
  role: string;
  status: string;
  mfa_enrolled_at: string | null;
  failed_login_count: number;
  locked_until: string | null;
}

export interface StaffLoginInput {
  readonly email: string;
  readonly password: string;
  readonly ip?: string | null;
  readonly userAgent?: string | null;
  readonly now?: Date;
}

/**
 * There is NO successful outcome that returns an authorized session.
 *
 * Note the result union: the best a password can achieve is `mfa_required`. That
 * is deliberate and is the whole point of separating the two steps — there is no
 * code path here that produces a session holding a permission, so no future edit
 * to this function can accidentally create one.
 */
export async function loginStaff(
  db: CollectDatabase,
  input: StaffLoginInput,
): Promise<StaffLoginResult> {
  const now = input.now ?? new Date();
  const email = input.email.trim().toLowerCase();

  const rows = await db.withService(async ({ tx }) => {
    const result = await tx.execute(sql`
      SELECT id, public_id, email, password_hash, role::text AS role, status::text AS status,
             mfa_enrolled_at, failed_login_count, locked_until
        FROM collect.platform_staff
       WHERE lower(email) = ${email}
       LIMIT 1
    `);
    return (result as unknown as { rows: StaffRow[] }).rows;
  });

  const row = rows[0];

  /*
   * A missing account still costs a bcrypt comparison against a dummy hash —
   * `verifyPassword` does that internally when handed a null hash. Returning
   * early here would make "no such staff member" measurably faster than "wrong
   * password", which enumerates PulsePay's staff directory.
   */
  const passwordMatches = await verifyPassword(input.password, row?.password_hash ?? null);

  if (!row) return { outcome: "invalid_credentials" };

  const lockout = {
    failedLoginCount: row.failed_login_count,
    lockedUntil: row.locked_until ? new Date(row.locked_until) : null,
  };

  if (isLockedOut(lockout, now)) {
    // Checked BEFORE the password result is acted on, so a locked account cannot
    // be probed for password correctness by watching which error comes back.
    return { outcome: "locked_out", lockedUntil: lockout.lockedUntil as Date };
  }

  if (!passwordMatches) {
    const failed = lockout.failedLoginCount + 1;
    const lockUntil =
      failed >= MAX_FAILED_LOGINS ? new Date(now.getTime() + LOCKOUT_DURATION_MS) : null;
    await db.withService(async ({ tx }) => {
      await tx.execute(sql`
        UPDATE collect.platform_staff
           SET failed_login_count = ${failed},
               locked_until       = ${lockUntil ? lockUntil.toISOString() : null}::timestamptz,
               updated_at         = ${now.toISOString()}::timestamptz
         WHERE id = ${row.id}
      `);
    });
    return { outcome: "invalid_credentials" };
  }

  /*
   * The password was right. Everything below happens only for a caller who
   * already holds the credential, so it may be specific.
   */
  if (row.status !== "active") return { outcome: "account_disabled" };
  if (!isStaffRole(row.role)) {
    // The database holds a role this build does not know about. Refuse rather
    // than guess: inventing a permission set for an unknown role would either
    // grant nothing (and look like a broken login) or grant something nobody
    // reviewed.
    return { outcome: "account_disabled" };
  }

  await db.withService(async ({ tx }) => {
    await tx.execute(sql`
      UPDATE collect.platform_staff
         SET failed_login_count = 0,
             locked_until       = NULL,
             last_login_at      = ${now.toISOString()}::timestamptz,
             updated_at         = ${now.toISOString()}::timestamptz
       WHERE id = ${row.id}
    `);
  });

  const session = await createStaffSession(db, {
    platformStaffId: row.id,
    // Never true at this point, whatever the enrolment state.
    mfaSatisfied: false,
    ip: input.ip ?? null,
    userAgent: input.userAgent ?? null,
    now,
  });

  const common = {
    session,
    staffId: row.id,
    staffPublicId: row.public_id,
    role: row.role,
  } as const;

  return row.mfa_enrolled_at
    ? { outcome: "mfa_required", ...common }
    : { outcome: "mfa_enrollment_required", ...common };
}

// ---------------------------------------------------------------------------
// Provisioning
// ---------------------------------------------------------------------------

export type CreateStaffResult =
  | { readonly ok: true; readonly staffId: number; readonly publicId: string }
  | { readonly ok: false; readonly reason: "email_taken" | "weak_password"; readonly detail?: string };

let sequence = 0;

/**
 * Create a staff account.
 *
 * Used by the `staff:create` CLI to provision the first `super_admin` — which has
 * to exist before anybody can sign in to create anyone else — and by the staff
 * administration endpoint thereafter.
 *
 * The password goes through the same `checkPassword` policy as a merchant's. It
 * would be indefensible to hold platform operators to a weaker standard than the
 * merchants whose data they can read.
 */
export async function createStaffMember(
  db: CollectDatabase,
  input: {
    readonly email: string;
    readonly fullName: string;
    readonly password: string;
    readonly role: StaffRole;
    readonly createdBy: string;
    readonly now?: Date;
  },
): Promise<CreateStaffResult> {
  const now = input.now ?? new Date();
  const email = input.email.trim();

  const policy = checkPassword(input.password, email);
  if (!policy.acceptable) {
    return { ok: false, reason: "weak_password", detail: policy.message };
  }

  const existing = await db.withService(async ({ tx }) => {
    const result = await tx.execute(sql`
      SELECT id FROM collect.platform_staff WHERE lower(email) = ${email.toLowerCase()} LIMIT 1
    `);
    return (result as unknown as { rows: unknown[] }).rows.length > 0;
  });
  if (existing) return { ok: false, reason: "email_taken" };

  const hash = await hashPassword(input.password);
  sequence += 1;
  const publicId = `stf_${now.getTime().toString(36)}${sequence.toString(36)}`;

  const rows = await db.withService(async ({ tx }) => {
    const result = await tx.execute(sql`
      INSERT INTO collect.platform_staff
        (public_id, email, full_name, password_hash, role, status, password_changed_at,
         created_by, created_at, updated_at)
      VALUES (
        ${publicId}, ${email}, ${input.fullName}, ${hash},
        ${input.role}::collect.platform_staff_role, 'active',
        ${now.toISOString()}::timestamptz, ${input.createdBy},
        ${now.toISOString()}::timestamptz, ${now.toISOString()}::timestamptz
      )
      RETURNING id
    `);
    return (result as unknown as { rows: { id: number }[] }).rows;
  });

  const created = rows[0];
  if (!created) return { ok: false, reason: "email_taken" };
  /*
   * Created `active` but NOT enrolled in MFA, so the account cannot do anything
   * until its owner completes enrolment. That is why provisioning can safely hand
   * over a password out of band: the password alone is not sufficient to use the
   * console.
   */
  return { ok: true, staffId: created.id, publicId };
}
