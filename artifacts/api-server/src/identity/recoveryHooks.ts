import { and, eq, gte, isNull, lte } from "drizzle-orm";

import { biometricConsents, facialEnrollments, facialVerificationSessions } from "@workspace/db";

import { db as defaultDb } from "../db";
import { activeConsent, initiateVerification, lockState, type OpenedSession } from "./facialEnrollmentService";
import { hasConfirmedIdentity, recordIdentityAccess } from "./identityVault";
import { getFaceProvider } from "./providers";

type Db = typeof defaultDb;

/**
 * Integration surface for account recovery.
 *
 * The recovery and security workflows are owned elsewhere; this module is the only thing they
 * need from the Identity system, and it deliberately does NOT decide recovery policy (which
 * channel, which second factor, what gets reset). It answers three questions:
 *
 *   1. Can this customer prove their face right now?           → getRecoveryReadiness
 *   2. Start a face check for recovery.                         → startRecoveryFaceCheck
 *   3. Did they pass one — and spend that proof exactly once.   → consumeRecoveryProof
 *
 * The caller is responsible for having identified the customer (e.g. an email/phone OTP) before
 * calling 2 or 3: these functions take a user id, not a session. A face check proves "the person
 * enrolled on this PulsePay identity is present", never who the caller claims to be by itself.
 */

export const RECOVERY_PROOF_MAX_AGE_MINUTES = 10;

/**
 * A face enrolled less than this long ago cannot be used for recovery.
 *
 * Smile ID SmartSelfie compares later selfies to the FIRST face enrolled; it does not compare that
 * face to the BVN/NIN registry photo (that is Smile's Biometric KYC, which requires sending the
 * BVN/NIN to Smile — not authorized). So an enrollment proves "same person as at enrollment", and
 * an enrollment from a hijacked session would vouch for the attacker. The owner is emailed on
 * every enrollment; this window gives them time to see it and remove it before it can be used.
 */
export function recoveryCoolingOffHours(): number {
  const raw = Number(process.env.IDENTITY_RECOVERY_MIN_ENROLLMENT_HOURS);
  return Number.isFinite(raw) && raw >= 0 ? Math.min(raw, 24 * 30) : 72;
}

export interface RecoveryReadiness {
  /** A 9PSB-confirmed identity exists in the vault. */
  identityConfirmed: boolean;
  /** Provider configured (and, in production, approved). */
  providerAvailable: boolean;
  enrolled: boolean;
  consentActive: boolean;
  lockedUntil: Date | null;
  /** When the enrollment becomes usable for recovery (end of the cooling-off period). */
  usableForRecoveryFrom: Date | null;
  /**
   * Always false today: the enrolled face has not been matched to the BVN/NIN registry photo. A
   * recovery policy should treat a face check as a factor alongside others, not as sole proof.
   */
  faceBoundToRegistryPhoto: false;
  /** All of the above: a face check can be offered as a recovery factor. */
  faceRecoveryAvailable: boolean;
}

export async function getRecoveryReadiness(userId: string, dbh: Db = defaultDb, now = new Date()): Promise<RecoveryReadiness> {
  const provider = getFaceProvider();
  const providerAvailable = !!provider && provider.isConfigured();
  const identity = await hasConfirmedIdentity(userId, dbh);
  const [enrollment] = await dbh
    .select({ provider: facialEnrollments.provider, enrolledAt: facialEnrollments.enrolledAt })
    .from(facialEnrollments)
    .where(and(eq(facialEnrollments.userId, userId), eq(facialEnrollments.status, "ENROLLED")));
  const consent = await activeConsent(userId, dbh);
  const lock = await lockState(userId, dbh, now);
  const enrolled = !!enrollment && (!provider || enrollment.provider === provider.name);
  const usableFrom = enrollment?.enrolledAt
    ? new Date(enrollment.enrolledAt.getTime() + recoveryCoolingOffHours() * 3_600_000)
    : null;
  const cooled = !!usableFrom && usableFrom <= now;
  return {
    identityConfirmed: identity.ok && !identity.duplicate,
    providerAvailable,
    enrolled,
    consentActive: !!consent,
    lockedUntil: lock.lockedUntil,
    usableForRecoveryFrom: usableFrom,
    faceBoundToRegistryPhoto: false,
    faceRecoveryAvailable:
      providerAvailable && identity.ok && !identity.duplicate && enrolled && cooled && !!consent && !lock.locked,
  };
}

export class RecoveryNotAvailableError extends Error {
  readonly code = "FACE_RECOVERY_NOT_AVAILABLE";
  constructor(readonly reason: "COOLING_OFF" | "INVALID_REQUEST_ID", readonly usableFrom?: Date | null) {
    super(reason === "COOLING_OFF" ? "This face enrollment is too recent to use for recovery." : "A recovery request id is required.");
  }
}

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * Opens an ACCOUNT_RECOVERY face check for one recovery request. Same eligibility, limits and
 * lockout as any other check, plus the cooling-off rule. `recoveryRequestId` is the caller's own
 * id for the recovery attempt; the proof can later be spent only for that same id.
 */
export async function startRecoveryFaceCheck(
  userId: string,
  recoveryRequestId: string,
  dbh: Db = defaultDb,
  now = new Date(),
): Promise<OpenedSession> {
  if (!REQUEST_ID_RE.test(recoveryRequestId)) throw new RecoveryNotAvailableError("INVALID_REQUEST_ID");
  const [enrollment] = await dbh
    .select({ enrolledAt: facialEnrollments.enrolledAt })
    .from(facialEnrollments)
    .where(
      and(
        eq(facialEnrollments.userId, userId),
        eq(facialEnrollments.status, "ENROLLED"),
        lte(facialEnrollments.enrolledAt, new Date(now.getTime() - recoveryCoolingOffHours() * 3_600_000)),
      ),
    );
  if (!enrollment) {
    const [recent] = await dbh
      .select({ enrolledAt: facialEnrollments.enrolledAt })
      .from(facialEnrollments)
      .where(and(eq(facialEnrollments.userId, userId), eq(facialEnrollments.status, "ENROLLED")));
    if (recent?.enrolledAt) {
      throw new RecoveryNotAvailableError(
        "COOLING_OFF",
        new Date(recent.enrolledAt.getTime() + recoveryCoolingOffHours() * 3_600_000),
      );
    }
  }
  return initiateVerification(userId, { purpose: "ACCOUNT_RECOVERY", recoveryRequestId }, dbh, now);
}

/**
 * Spend a passed recovery face check. Returns true at most once per session, only for:
 *   - this customer's session,
 *   - purpose ACCOUNT_RECOVERY, kind VERIFICATION, status PASSED (decided server-side by Smile ID),
 *   - opened for the SAME recovery request,
 *   - decided within RECOVERY_PROOF_MAX_AGE_MINUTES,
 *   - consent still active.
 * Atomic (single conditional UPDATE), so two concurrent recovery requests cannot both use it.
 */
export async function consumeRecoveryProof(
  userId: string,
  sessionId: string,
  recoveryRequestId: string,
  opts: { actorId?: string; ip?: string | null } = {},
  dbh: Db = defaultDb,
  now = new Date(),
): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(sessionId) || !REQUEST_ID_RE.test(recoveryRequestId)) return false;
  const [consent] = await dbh
    .select({ id: biometricConsents.id })
    .from(biometricConsents)
    .where(and(eq(biometricConsents.userId, userId), isNull(biometricConsents.withdrawnAt)))
    .limit(1);
  if (!consent) return false;
  const since = new Date(now.getTime() - RECOVERY_PROOF_MAX_AGE_MINUTES * 60_000);
  const spent = await dbh
    .update(facialVerificationSessions)
    .set({ recoveryProofConsumedAt: now })
    .where(
      and(
        eq(facialVerificationSessions.id, sessionId),
        eq(facialVerificationSessions.userId, userId),
        eq(facialVerificationSessions.kind, "VERIFICATION"),
        eq(facialVerificationSessions.purpose, "ACCOUNT_RECOVERY"),
        eq(facialVerificationSessions.status, "PASSED"),
        eq(facialVerificationSessions.recoveryRequestId, recoveryRequestId),
        isNull(facialVerificationSessions.recoveryProofConsumedAt),
        gte(facialVerificationSessions.decidedAt, since),
      ),
    )
    .returning({ id: facialVerificationSessions.id });
  const ok = spent.length > 0;
  await recordIdentityAccess(
    { type: "system", id: opts.actorId ?? "account-recovery", ip: opts.ip ?? null },
    { action: ok ? "RECOVERY_PROOF_CONSUMED" : "RECOVERY_PROOF_REFUSED", targetUserId: userId, fields: [sessionId] },
    dbh,
  ).catch(() => {});
  return ok;
}
