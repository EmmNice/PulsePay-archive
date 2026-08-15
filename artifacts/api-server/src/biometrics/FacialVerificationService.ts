/**
 * Facial verification — the only entry point features may use.
 *
 * ## What this owns
 *
 * Method selection, the baseline artifact, the match threshold, the attempt
 * ceiling, and the audit trail. Callers say "verify this person for this purpose"
 * and get a decision; they never choose a provider, hold a threshold, or decide
 * what counts as a match.
 *
 * ## Method 1 and Method 2
 *
 * **Method 1 — stored baseline.** Compare the live selfie against the artifact we
 * captured when the customer's identity was verified. Cheap, no upstream call, and
 * available for anyone with a baseline.
 *
 * **Method 2 — identity authority.** Route the customer's verified BVN or NIN plus
 * the live selfie to the biometric engine, which compares against the face on the
 * identity record. Used when no baseline exists, and used *in preference* to
 * Method 1 when the provider cannot do 1:1 comparison — which is the case for 9PSB
 * today.
 *
 * Selection is by capability, not by configuration, so adding a provider that can
 * do 1:1 comparison changes which method runs with no change to any caller.
 *
 * ## What this deliberately does not do
 *
 * It does not decide what a match *authorises*. `verify()` returns a decision and
 * writes an audit row; clearing `requiresFacialVerification`, releasing a lockout
 * or permitting a password reset are the caller's business, because those are
 * account-state changes and belong with the code that owns that state.
 *
 * It never persists the live selfie. The image exists for the duration of one call.
 * The baseline is the only face artifact stored, it is encrypted at rest, and it is
 * only ever written from a check the identity provider validated.
 */
import { randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";

import { users } from "@workspace/db";

import { db } from "../db.js";
import { decryptPii, encryptPii } from "../kyc.js";
import { logSecurityEvent } from "../securityTelemetry.js";
import { biometricConfig } from "./config/BiometricConfig.js";
import { getFacialProvider } from "./FacialVerificationProviderFactory.js";
import {
  FacialVerificationError,
  type FacialComparisonResult,
  type FacialVerificationMethod,
  type FacialVerificationPurpose,
} from "./types/IFacialVerificationProvider.js";

export interface FacialVerificationDecision {
  /** Whether the check passed BOTH the provider verdict and our threshold. */
  verified: boolean;
  confidence: number;
  /** True when the score was derived from a boolean verdict rather than measured. */
  scoreIsDerived: boolean;
  method: FacialVerificationMethod;
  provider: string;
  /** Customer-safe explanation when `verified` is false. */
  reason?: string;
  /** Facial attempts left before the check itself is blocked. */
  attemptsLeft?: number;
  /** Set when the facial check is blocked outright. */
  blockedUntil?: Date;
}

interface VerifySubject {
  id: string;
  faceTemplateEncrypted: string | null;
  bvnEncrypted: string | null;
  ninEncrypted: string | null;
  bvnVerified: boolean | null;
  ninVerified: boolean | null;
  phone: string | null;
  facialVerificationAttempts: number;
  facialVerificationBlockedUntil: Date | null;
}

/** Decoded size of a base64 image, without allocating the buffer. */
function base64Bytes(value: string): number {
  const body = value.includes(",") ? value.slice(value.indexOf(",") + 1) : value;
  const padding = body.endsWith("==") ? 2 : body.endsWith("=") ? 1 : 0;
  return Math.floor((body.length * 3) / 4) - padding;
}

async function loadSubject(userId: string): Promise<VerifySubject | null> {
  const [row] = await db
    .select({
      id: users.id,
      faceTemplateEncrypted: users.faceTemplateEncrypted,
      bvnEncrypted: users.bvnEncrypted,
      ninEncrypted: users.ninEncrypted,
      bvnVerified: users.bvnVerified,
      ninVerified: users.ninVerified,
      phone: users.phone,
      facialVerificationAttempts: users.facialVerificationAttempts,
      facialVerificationBlockedUntil: users.facialVerificationBlockedUntil,
    })
    .from(users)
    .where(eq(users.id, userId));
  return row ?? null;
}

/**
 * Record the attempt. Append-only, and it never contains the image.
 *
 * Written for successes as well as failures: a run of near-threshold passes on one
 * account is only visible as a pattern if the passes are recorded too.
 */
async function recordAttempt(row: {
  userId: string;
  purpose: FacialVerificationPurpose;
  method: FacialVerificationMethod;
  provider: string;
  matched: boolean;
  confidence: number | null;
  threshold: number;
  failureReason?: string;
  ip?: string;
}): Promise<void> {
  try {
    await db.execute(sql`
      INSERT INTO facial_verification_attempts
        (user_id, purpose, method, provider, matched, confidence, threshold, failure_reason, ip)
      VALUES (
        ${row.userId}, ${row.purpose}, ${row.method}, ${row.provider}, ${row.matched},
        ${row.confidence}, ${row.threshold}, ${row.failureReason ?? null}, ${row.ip ?? null}
      )
    `);
  } catch (err: any) {
    // An audit write failing must not decide the customer's outcome, but it must
    // be loud: this is the evidence trail for an authentication control.
    console.error("[Facial] Failed to record verification attempt:", err?.message ?? err);
  }
}

/**
 * Which comparison to run for this customer.
 *
 * Capability first, then what we hold. A provider that cannot compare two images
 * gets routed to the identity authority even when a baseline exists, because a
 * baseline we cannot use is not a reason to refuse the check.
 */
export function resolveMethod(
  subject: Pick<VerifySubject, "faceTemplateEncrypted" | "bvnVerified" | "ninVerified" | "bvnEncrypted" | "ninEncrypted">,
): FacialVerificationMethod | null {
  const provider = getFacialProvider();
  const hasBaseline = Boolean(subject.faceTemplateEncrypted);
  const hasVerifiedIdentity =
    (subject.bvnVerified === true && Boolean(subject.bvnEncrypted)) ||
    (subject.ninVerified === true && Boolean(subject.ninEncrypted));

  if (hasBaseline && provider.capabilities.compareToBaseline) return "BASELINE_TEMPLATE";
  if (hasVerifiedIdentity && provider.capabilities.verifyAgainstIdentity) return "IDENTITY_AUTHORITY";
  return null;
}

export const FacialVerificationService = {
  /** Whether a facial check can be attempted at all in this deployment. */
  isAvailable(): boolean {
    try {
      return getFacialProvider().isConfigured();
    } catch {
      return false;
    }
  },

  providerName(): string {
    try {
      return getFacialProvider().name;
    } catch {
      return "none";
    }
  },

  /**
   * Whether this specific customer could pass a facial check if asked.
   *
   * Called before *requiring* one, so the product never routes someone into a gate
   * they have no way through — which for an account lockout would be a permanent
   * lockout.
   */
  async canVerify(userId: string): Promise<boolean> {
    if (!this.isAvailable()) return false;
    const subject = await loadSubject(userId);
    if (!subject) return false;
    return resolveMethod(subject) !== null;
  },

  /**
   * Run a facial check.
   *
   * Never throws for an ordinary outcome — a non-match, a missing baseline, a
   * blocked customer and a provider outage all come back as a decision with a
   * reason, because every caller is an auth path that must respond rather than 500.
   */
  async verify(params: {
    userId: string;
    liveImage: string;
    purpose: FacialVerificationPurpose;
    ip?: string;
  }): Promise<FacialVerificationDecision> {
    const threshold = biometricConfig.matchThreshold;
    const subject = await loadSubject(params.userId);

    if (!subject) {
      return {
        verified: false,
        confidence: 0,
        scoreIsDerived: true,
        method: "IDENTITY_AUTHORITY",
        provider: this.providerName(),
        reason: "We could not find this account.",
      };
    }

    // ── Brute-force ceiling on the check itself ─────────────────────────────
    const now = new Date();
    if (subject.facialVerificationBlockedUntil && subject.facialVerificationBlockedUntil > now) {
      return {
        verified: false,
        confidence: 0,
        scoreIsDerived: true,
        method: "IDENTITY_AUTHORITY",
        provider: this.providerName(),
        reason: "Too many failed face checks. Please try again later or contact support.",
        blockedUntil: subject.facialVerificationBlockedUntil,
      };
    }

    if (!params.liveImage) {
      return {
        verified: false,
        confidence: 0,
        scoreIsDerived: true,
        method: "IDENTITY_AUTHORITY",
        provider: this.providerName(),
        reason: "No photo was received. Please try again.",
      };
    }
    if (base64Bytes(params.liveImage) > biometricConfig.maxImageBytes) {
      return {
        verified: false,
        confidence: 0,
        scoreIsDerived: true,
        method: "IDENTITY_AUTHORITY",
        provider: this.providerName(),
        reason: "That photo is too large. Please retake it.",
      };
    }

    const method = resolveMethod(subject);
    if (!method) {
      return {
        verified: false,
        confidence: 0,
        scoreIsDerived: true,
        method: "IDENTITY_AUTHORITY",
        provider: this.providerName(),
        reason:
          "We do not hold a verified identity we can check your face against. Please contact support to restore access.",
      };
    }

    const provider = getFacialProvider();
    const reference = `FV${Date.now()}${randomUUID().replace(/-/g, "").slice(0, 6)}`.slice(0, 18);

    let result: FacialComparisonResult;
    try {
      if (method === "BASELINE_TEMPLATE") {
        result = await provider.compareToBaseline({
          liveImage: params.liveImage,
          baseline: decryptPii(subject.faceTemplateEncrypted!),
          reference,
        });
      } else {
        // Method 2: route the verified identity number to the engine. Decrypted
        // here and never logged; the adapter passes it straight to the provider.
        const useBvn = subject.bvnVerified === true && Boolean(subject.bvnEncrypted);
        const identityNumber = decryptPii((useBvn ? subject.bvnEncrypted : subject.ninEncrypted)!);
        result = await provider.verifyAgainstIdentity({
          liveImage: params.liveImage,
          identity: {
            type: useBvn ? "BVN" : "NIN",
            number: identityNumber,
            phone: subject.phone ?? "",
          },
          reference,
        });
      }
    } catch (err: any) {
      const code = err instanceof FacialVerificationError ? err.code : "PROVIDER_UNAVAILABLE";
      /*
       * A provider failure does NOT spend an attempt.
       *
       * Counting our own outage against the customer's budget would let an upstream
       * incident lock people out of their accounts permanently — the check would
       * exhaust its attempts without ever having compared a face.
       */
      await recordAttempt({
        userId: params.userId,
        purpose: params.purpose,
        method,
        provider: provider.name,
        matched: false,
        confidence: null,
        threshold,
        failureReason: `${code}: ${err?.message ?? "provider error"}`,
        ip: params.ip,
      });
      return {
        verified: false,
        confidence: 0,
        scoreIsDerived: true,
        method,
        provider: provider.name,
        reason:
          code === "NO_BASELINE"
            ? "We do not have a reference photo for you yet. Please contact support to restore access."
            : "Face verification is temporarily unavailable. Please try again shortly.",
      };
    }

    /*
     * Both conditions must hold. The provider's verdict is authoritative for a
     * rejection, and the threshold is ours — a provider that returns
     * `matched: true` with a 0.6 similarity has not met our bar, and one that says
     * no is a no regardless of the number beside it.
     */
    const verified = result.matched && result.confidence >= threshold;

    await recordAttempt({
      userId: params.userId,
      purpose: params.purpose,
      method,
      provider: provider.name,
      matched: verified,
      confidence: result.confidence,
      threshold,
      failureReason: verified ? undefined : (result.failureReason ?? "Below match threshold"),
      ip: params.ip,
    });

    if (verified) {
      await db
        .update(users)
        .set({
          facialVerificationAttempts: 0,
          facialVerificationBlockedUntil: null,
          facialVerifiedAt: now,
        })
        .where(eq(users.id, params.userId));

      await logSecurityEvent("facial_verification_passed", {
        userId: params.userId,
        ipAddress: params.ip,
        details: `Facial check passed for ${params.purpose} via ${method} (provider ${provider.name})`,
      }).catch(() => {});

      return {
        verified: true,
        confidence: result.confidence,
        scoreIsDerived: result.scoreIsDerived,
        method,
        provider: provider.name,
      };
    }

    // ── Failed match: spend an attempt, atomically ──────────────────────────
    const [updated] = await db
      .update(users)
      .set({ facialVerificationAttempts: sql`${users.facialVerificationAttempts} + 1` })
      .where(eq(users.id, params.userId))
      .returning({ attempts: users.facialVerificationAttempts });

    const attempts = updated?.attempts ?? biometricConfig.maxAttempts;
    const exhausted = attempts >= biometricConfig.maxAttempts;
    let blockedUntil: Date | undefined;

    if (exhausted) {
      blockedUntil = new Date(now.getTime() + biometricConfig.blockDurationMs);
      await db
        .update(users)
        .set({ facialVerificationAttempts: 0, facialVerificationBlockedUntil: blockedUntil })
        .where(eq(users.id, params.userId));
    }

    await logSecurityEvent("facial_verification_failed", {
      userId: params.userId,
      ipAddress: params.ip,
      details: `Facial check failed for ${params.purpose} via ${method} (attempt ${attempts}${exhausted ? ", now blocked" : ""})`,
    }).catch(() => {});

    return {
      verified: false,
      confidence: result.confidence,
      scoreIsDerived: result.scoreIsDerived,
      method,
      provider: provider.name,
      reason: exhausted
        ? "Too many failed face checks. Please try again later or contact support."
        : "That photo did not match our records. Make sure your face is well lit and try again.",
      attemptsLeft: exhausted ? 0 : Math.max(0, biometricConfig.maxAttempts - attempts),
      ...(blockedUntil ? { blockedUntil } : {}),
    };
  },

  /**
   * Store a baseline face artifact after an identity check the provider validated.
   *
   * Only ever called from a validated FACIAL identity check — the artifact's value
   * is that a third party attested this face belonged to the identity at the moment
   * of capture. Storing a selfie nobody validated would give us a reference photo
   * of whoever was holding the phone.
   */
  async captureBaseline(params: {
    userId: string;
    image: string;
    source: "9PSB" | "MANUAL_REVIEW";
  }): Promise<boolean> {
    if (!biometricConfig.storeBaseline) return false;
    try {
      await db
        .update(users)
        .set({
          faceTemplateEncrypted: encryptPii(params.image),
          faceTemplateSource: params.source,
          faceTemplateCapturedAt: new Date(),
        })
        .where(eq(users.id, params.userId));
      return true;
    } catch (err: any) {
      // Never fail the KYC flow because the baseline could not be kept: the
      // identity check itself has already succeeded, and Method 2 remains available.
      console.error("[Facial] Failed to store baseline artifact:", err?.message ?? err);
      return false;
    }
  },

  /** Discard a stored baseline. Used by the erasure path. */
  async clearBaseline(userId: string): Promise<void> {
    await db
      .update(users)
      .set({
        faceTemplateEncrypted: null,
        faceTemplateObjectKey: null,
        faceTemplateSource: null,
        faceTemplateCapturedAt: null,
      })
      .where(eq(users.id, userId));
  },
};
