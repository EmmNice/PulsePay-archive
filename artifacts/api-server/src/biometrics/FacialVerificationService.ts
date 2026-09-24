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
  verified: boolean;
  confidence: number;
  scoreIsDerived: boolean;
  method: FacialVerificationMethod;
  provider: string;
  reason?: string;
  attemptsLeft?: number;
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
    console.error("[Facial] Failed to record verification attempt:", err?.message ?? err);
  }
}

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

  async canVerify(userId: string): Promise<boolean> {
    if (!this.isAvailable()) return false;
    const subject = await loadSubject(userId);
    if (!subject) return false;
    return resolveMethod(subject) !== null;
  },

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
      console.error("[Facial] Failed to store baseline artifact:", err?.message ?? err);
      return false;
    }
  },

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
