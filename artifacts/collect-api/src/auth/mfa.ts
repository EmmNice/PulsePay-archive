/**
 * The MFA lifecycle: enrol, confirm, and verify on login.
 *
 * Phase 3 built the primitives — `verifyTotp` with replay protection, the encrypted
 * secret column, the `mfa_last_step` counter — and left the orchestration for the phase
 * that has an HTTP surface. This is that orchestration, and nothing here re-implements a
 * primitive.
 *
 * WHY ENROLMENT IS TWO STEPS
 *
 *   `begin` generates a secret and stores it, but does NOT set `mfa_enrolled_at`.
 *   `confirm` requires a valid code before it does. The gap is deliberate: a user who
 *   scans the QR code but never proves their authenticator produced a working code has
 *   not enrolled, and marking them enrolled would lock them out of their own account —
 *   the secret is stored, the app was never set up, and every future login demands a
 *   code they cannot generate. So enrolment is not complete until a code round-trips.
 *
 * WHY THE SECRET IS DECRYPTED PER CALL AND NEVER RETURNED
 *
 *   The plaintext secret exists in memory only for the duration of a verification and
 *   is never part of any return value or log line. The one time it leaves the server is
 *   the otpauth URI at enrolment, which the user must see once to configure their app.
 */
import { and, eq, isNull, isNotNull, sql } from "drizzle-orm";
import type { CollectDatabase } from "../db/client.js";
import { decryptSecret, encryptSecret } from "../crypto/secrets.js";
import { generateTotpSecret, otpauthUri, verifyTotp } from "./totp.js";
import * as schema from "../db/schema/index.js";

export interface MfaDeps {
  readonly db: CollectDatabase;
  /** AES-256 key, from COLLECT_ENCRYPTION_KEY. Never logged, never returned. */
  readonly encryptionKey: Buffer;
  readonly now: () => Date;
}

export interface EnrolmentChallenge {
  /** The base32 secret, shown once so the user can key it in manually. */
  readonly secret: string;
  /** The otpauth:// URI an authenticator app scans. Shown once. */
  readonly uri: string;
}

/**
 * Begin enrolment: mint a secret, store it, and return the provisioning material.
 *
 * Re-enrolment is permitted for a user who is not yet enrolled, and each call mints a
 * FRESH secret — so a half-finished attempt is simply overwritten rather than leaving a
 * stale secret that a later confirm might match. A user who IS enrolled must reset
 * first (revoking sessions), which is a separate, deliberately heavier action.
 */
export async function beginMfaEnrolment(
  deps: MfaDeps,
  businessUserId: number,
): Promise<EnrolmentChallenge | { readonly error: "already_enrolled" }> {
  const secret = generateTotpSecret();
  const email = await deps.db.withService(async ({ tx }) => {
    const rows = await tx
      .update(schema.businessUsers)
      .set({
        mfaSecretEnc: encryptSecret(secret, "mfa_secret", deps.encryptionKey),
        // A fresh enrolment attempt clears any spent-step marker from a previous one,
        // so the first confirming code is not rejected as a replay.
        mfaLastStep: null,
        updatedAt: deps.now(),
      })
      .where(
        and(
          eq(schema.businessUsers.id, businessUserId),
          // Only while not yet enrolled. An enrolled user changing their secret is a
          // reset, which must revoke sessions and is handled elsewhere.
          isNull(schema.businessUsers.mfaEnrolledAt),
        ),
      )
      .returning({ email: schema.businessUsers.email });
    return rows[0]?.email ?? null;
  });

  if (!email) return { error: "already_enrolled" };

  return {
    secret,
    uri: otpauthUri({ secretBase32: secret, account: email, issuer: "PulsePay Collect" }),
  };
}

export type ConfirmResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "no_pending_secret" | "invalid_code" | "replayed" };

/**
 * Confirm enrolment by proving a working code.
 *
 * Only now is `mfa_enrolled_at` set. The matched step is recorded so the very code that
 * enrolled cannot immediately be replayed to satisfy the login that follows.
 */
export async function confirmMfaEnrolment(
  deps: MfaDeps,
  businessUserId: number,
  code: string,
): Promise<ConfirmResult> {
  return deps.db.withService(async ({ tx }) => {
    const rows = await tx
      .select({
        secretEnc: schema.businessUsers.mfaSecretEnc,
        enrolledAt: schema.businessUsers.mfaEnrolledAt,
        lastStep: schema.businessUsers.mfaLastStep,
      })
      .from(schema.businessUsers)
      .where(eq(schema.businessUsers.id, businessUserId))
      .limit(1);

    const row = rows[0];
    if (!row?.secretEnc || row.enrolledAt) {
      // No secret to confirm, or already enrolled. Either way there is nothing to do,
      // and saying which would leak enrolment state.
      return { ok: false, reason: "no_pending_secret" as const };
    }

    const secret = decryptSecret(row.secretEnc, "mfa_secret", deps.encryptionKey);
    const result = verifyTotp(secret, code, {
      now: Math.floor(deps.now().getTime() / 1000),
      lastAcceptedStep: row.lastStep,
    });

    if (!result.valid) {
      return { ok: false, reason: result.reason === "replayed" ? "replayed" : "invalid_code" };
    }

    await tx
      .update(schema.businessUsers)
      .set({ mfaEnrolledAt: deps.now(), mfaLastStep: result.step, updatedAt: deps.now() })
      .where(eq(schema.businessUsers.id, businessUserId));

    return { ok: true };
  });
}

export type VerifyResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "not_enrolled" | "invalid_code" | "replayed" };

/**
 * Verify a login code against the enrolled secret.
 *
 * The matched step is persisted so a code cannot be used twice — the property that
 * makes an intercepted code useless the moment it has been spent. `replayed` is
 * reported distinctly from `invalid_code` so the caller can treat a reused-but-correct
 * code as a security signal rather than a typo.
 */
export async function verifyMfaCode(
  deps: MfaDeps,
  businessUserId: number,
  code: string,
): Promise<VerifyResult> {
  return deps.db.withService(async ({ tx }) => {
    const rows = await tx
      .select({
        secretEnc: schema.businessUsers.mfaSecretEnc,
        lastStep: schema.businessUsers.mfaLastStep,
      })
      .from(schema.businessUsers)
      .where(
        and(
          eq(schema.businessUsers.id, businessUserId),
          isNotNull(schema.businessUsers.mfaEnrolledAt),
        ),
      )
      .limit(1);

    const row = rows[0];
    if (!row?.secretEnc) return { ok: false, reason: "not_enrolled" as const };

    const secret = decryptSecret(row.secretEnc, "mfa_secret", deps.encryptionKey);
    const result = verifyTotp(secret, code, {
      now: Math.floor(deps.now().getTime() / 1000),
      lastAcceptedStep: row.lastStep,
    });

    if (!result.valid) {
      return { ok: false, reason: result.reason === "replayed" ? "replayed" : "invalid_code" };
    }

    /*
     * The step is advanced with a guard, not a blind write.
     *
     * `mfa_last_step = greatest(step, current)` under a `WHERE mfa_last_step IS
     * DISTINCT FROM ...` guard means two requests racing with the same code cannot both
     * win: the second sees the step already spent. Without this, a code submitted twice
     * in the same instant could satisfy two logins.
     */
    const advanced = await tx
      .update(schema.businessUsers)
      .set({ mfaLastStep: result.step, updatedAt: deps.now() })
      .where(
        and(
          eq(schema.businessUsers.id, businessUserId),
          sql`(${schema.businessUsers.mfaLastStep} IS NULL OR ${schema.businessUsers.mfaLastStep} < ${result.step})`,
        ),
      )
      .returning({ id: schema.businessUsers.id });

    if (advanced.length === 0) {
      // Another request advanced the step first with this same code. That is a replay,
      // even though the code was correct.
      return { ok: false, reason: "replayed" };
    }

    return { ok: true };
  });
}
