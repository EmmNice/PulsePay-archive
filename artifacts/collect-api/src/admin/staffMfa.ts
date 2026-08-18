/**
 * The second factor for platform staff.
 *
 * Mandatory for every staff role, without exception. Merchant users require it
 * only for `owner` and `finance`; a console that can suspend a merchant and read
 * every merchant's transactions does not get to make it optional for anybody.
 *
 * The TOTP implementation, the encryption envelope and the replay defence are all
 * the existing ones (`auth/totp.ts`, `crypto/secrets.ts`). Only the table binding
 * is new — `auth/mfa.ts` is hard-bound to `business_users`, and parameterising it
 * on a table would produce a function whose safety depends on its caller.
 */
import { sql } from "drizzle-orm";
import type { CollectDatabase } from "../db/client.js";
import { decryptSecret, encryptSecret } from "../crypto/secrets.js";
import { generateTotpSecret, otpauthUri, verifyTotp } from "../auth/totp.js";

export interface StaffMfaDeps {
  readonly db: CollectDatabase;
  /** AES-256 key from COLLECT_ENCRYPTION_KEY. Never logged, never returned. */
  readonly encryptionKey: Buffer;
  readonly now: () => Date;
}

export interface StaffEnrolmentChallenge {
  /** The base32 secret, shown exactly once so it can be keyed in by hand. */
  readonly secret: string;
  /** The otpauth:// URI an authenticator app scans. Shown exactly once. */
  readonly uri: string;
}

/**
 * Begin enrolment: mint a secret, seal it, store it, return the provisioning
 * material.
 *
 * Each call mints a FRESH secret, so an abandoned half-enrolment is overwritten
 * rather than leaving a stale secret that a later confirm might match. A staff
 * member who is already enrolled must be reset by a `super_admin` — a separate,
 * deliberately heavier action that also revokes their sessions.
 */
export async function beginStaffMfaEnrolment(
  deps: StaffMfaDeps,
  platformStaffId: number,
): Promise<StaffEnrolmentChallenge | { readonly error: "already_enrolled" }> {
  const secret = generateTotpSecret();
  const sealed = encryptSecret(secret, "mfa_secret", deps.encryptionKey);

  const rows = await deps.db.withService(async ({ tx }) => {
    const result = await tx.execute(sql`
      UPDATE collect.platform_staff
         SET mfa_secret_enc = ${sealed},
             mfa_last_step  = NULL,
             updated_at     = ${deps.now().toISOString()}::timestamptz
       WHERE id = ${platformStaffId}
         AND mfa_enrolled_at IS NULL
       RETURNING email
    `);
    return (result as unknown as { rows: { email: string }[] }).rows;
  });

  const row = rows[0];
  if (!row) return { error: "already_enrolled" };

  return {
    secret,
    uri: otpauthUri({
      secretBase32: secret,
      account: row.email,
      issuer: "PulsePay Collect Admin",
    }),
  };
}

export type StaffConfirmResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "no_pending_secret" | "invalid_code" | "replayed" };

/**
 * Confirm enrolment by proving a working code.
 *
 * Only now is `mfa_enrolled_at` set, and the matched step is recorded so the very
 * code that completed enrolment cannot immediately be replayed to satisfy the
 * login that follows.
 */
export async function confirmStaffMfaEnrolment(
  deps: StaffMfaDeps,
  platformStaffId: number,
  code: string,
): Promise<StaffConfirmResult> {
  return deps.db.withService(async ({ tx }) => {
    const queried = await tx.execute(sql`
      SELECT mfa_secret_enc, mfa_enrolled_at, mfa_last_step
        FROM collect.platform_staff
       WHERE id = ${platformStaffId}
       LIMIT 1
    `);
    const rows = (
      queried as unknown as {
        rows: {
          mfa_secret_enc: Buffer | null;
          mfa_enrolled_at: string | null;
          mfa_last_step: number | null;
        }[];
      }
    ).rows;

    const row = rows[0];
    // No secret, or already enrolled. Either way there is nothing to confirm, and
    // saying which would disclose enrolment state to a caller who may not be the
    // account's owner.
    if (!row?.mfa_secret_enc || row.mfa_enrolled_at) {
      return { ok: false, reason: "no_pending_secret" as const };
    }

    const secret = decryptSecret(row.mfa_secret_enc, "mfa_secret", deps.encryptionKey);
    const result = verifyTotp(secret, code, {
      now: Math.floor(deps.now().getTime() / 1000),
      lastAcceptedStep: row.mfa_last_step,
    });

    if (!result.valid) {
      return { ok: false, reason: result.reason === "replayed" ? "replayed" : "invalid_code" };
    }

    await tx.execute(sql`
      UPDATE collect.platform_staff
         SET mfa_enrolled_at = ${deps.now().toISOString()}::timestamptz,
             mfa_last_step   = ${result.step},
             updated_at      = ${deps.now().toISOString()}::timestamptz
       WHERE id = ${platformStaffId}
    `);

    return { ok: true };
  });
}

export type StaffVerifyResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "not_enrolled" | "invalid_code" | "replayed" };

/**
 * Verify a login code against the enrolled secret.
 *
 * The matched step is persisted, which is what makes an intercepted code useless
 * the moment it has been spent. `replayed` is reported distinctly from
 * `invalid_code` so the caller can audit a reused-but-correct code as a security
 * signal rather than a typo — for a staff console that distinction is the
 * difference between a tired operator and an attacker with a captured code.
 */
export async function verifyStaffMfaCode(
  deps: StaffMfaDeps,
  platformStaffId: number,
  code: string,
): Promise<StaffVerifyResult> {
  return deps.db.withService(async ({ tx }) => {
    const queried = await tx.execute(sql`
      SELECT mfa_secret_enc, mfa_last_step
        FROM collect.platform_staff
       WHERE id = ${platformStaffId}
         AND mfa_enrolled_at IS NOT NULL
       LIMIT 1
    `);
    const rows = (
      queried as unknown as { rows: { mfa_secret_enc: Buffer | null; mfa_last_step: number | null }[] }
    ).rows;

    const row = rows[0];
    if (!row?.mfa_secret_enc) return { ok: false, reason: "not_enrolled" as const };

    const secret = decryptSecret(row.mfa_secret_enc, "mfa_secret", deps.encryptionKey);
    const result = verifyTotp(secret, code, {
      now: Math.floor(deps.now().getTime() / 1000),
      lastAcceptedStep: row.mfa_last_step,
    });

    if (!result.valid) {
      return { ok: false, reason: result.reason === "replayed" ? "replayed" : "invalid_code" };
    }

    await tx.execute(sql`
      UPDATE collect.platform_staff
         SET mfa_last_step = ${result.step},
             updated_at    = ${deps.now().toISOString()}::timestamptz
       WHERE id = ${platformStaffId}
    `);

    return { ok: true };
  });
}
