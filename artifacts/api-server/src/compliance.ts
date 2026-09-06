/**
 * Compliance Service
 *
 * Provides CBN/NFIU compliance infrastructure:
 *  - logComplianceAudit()       — immutable audit log writer
 *  - handleVerificationFailure() — increments failure count; auto-blocks at 3
 *  - applyComplianceRisk()      — derives risk_rating from KYC tier + signals
 *  - enforceComplianceLimits()  — Express middleware; blocks BLOCKED users
 *
 * All webhook data must flow through PaymentService → adapter → this module.
 * Never write direct gateway API calls here.
 */

import { db } from "./db";
import { eq, sql } from "drizzle-orm";
import { users } from "@workspace/db";
import { complianceAuditLogs } from "@workspace/db";
import type { WebhookEventDTO } from "./payment/types/dtos.js";
import type { ProviderName } from "./payment/types/IPaymentProvider.js";

export type ComplianceSeverity = "INFO" | "WARNING" | "CRITICAL";
export type ComplianceProvider = "PSB" | "FLUTTERWAVE" | "CARD_PROVIDER" | "VTPASS" | "SYSTEM";

/**
 * Provider → the label stored in the compliance audit log.
 *
 * ## Why a table and not a conditional chain
 *
 * This was `event.provider === "psb" ? "PSB" : event.provider === "flutterwave"
 * ? "FLUTTERWAVE" : ...` — a chain of vendor-name comparisons in core logic, the
 * pattern this refactor exists to remove. A lookup table does the same job with no
 * comparisons, and because it is typed as a total map over `ProviderName`, adding a
 * provider without giving it a label is a COMPILE error rather than a silent
 * downgrade to "SYSTEM" in a regulatory record.
 *
 * ## Why the labels are NOT simply the provider names
 *
 * These strings are already written to `compliance_audit_logs`. Changing them would
 * split existing history across two vocabularies for the same provider, so the
 * stored values are preserved exactly — including `CARD_PROVIDER` for the card
 * issuer, which was deliberately generic so a change of issuer would not require
 * rewriting audit rows. A new provider should reuse the label for its ROLE
 * (a replacement card issuer is also `CARD_PROVIDER`) rather than introducing its
 * own name, for the same reason.
 */
const COMPLIANCE_LABELS: Record<ProviderName, ComplianceProvider> = {
  psb: "PSB",
  flutterwave: "FLUTTERWAVE",
  allawee: "CARD_PROVIDER",
  // Swerv is a card issuer, so it takes the role label rather than its own name —
  // exactly the case the doc above describes. Audit history for the card-issuer
  // role therefore stays in one vocabulary across a change of issuer.
  swerv: "CARD_PROVIDER",
  /*
   * Its own name, not a role label — which looks like it contradicts the note above, so the
   * reasoning matters.
   *
   * `CARD_PROVIDER` exists because the card-issuer ROLE is filled by one vendor at a time, so a
   * generic label keeps audit history in one vocabulary across a change of issuer. Bills are not
   * like that: three providers vend bills CONCURRENTLY, and both incumbents are already recorded
   * under their own names (`PSB`, `FLUTTERWAVE`). A shared `BILL_PROVIDER` label would make a
   * regulatory record unable to say which of three companies handled a given vend — and for a
   * bill dispute that is the whole question.
   *
   * So the precedent to follow here is the bills one, not the cards one.
   */
  vtpass: "VTPASS",
  mock: "SYSTEM",
};

/** The audit label for a provider; `SYSTEM` when the event names nobody known. */
export function complianceLabelFor(provider: string | undefined | null): ComplianceProvider {
  if (!provider) return "SYSTEM";
  return COMPLIANCE_LABELS[provider as ProviderName] ?? "SYSTEM";
}
export type RiskRating = "LOW" | "MEDIUM" | "HIGH" | "BLOCKED";

// ── Audit log writer ──────────────────────────────────────────────────────────
// Inserts a row into compliance_audit_logs (immutable — Postgres rule blocks mutations).
export async function logComplianceAudit(params: {
  actorId: string;
  actionType: string;
  provider: ComplianceProvider;
  payload: Record<string, unknown>;
  severity: ComplianceSeverity;
}): Promise<void> {
  try {
    await db.insert(complianceAuditLogs).values({
      actorId: params.actorId,
      actionType: params.actionType,
      provider: params.provider,
      payload: JSON.stringify(params.payload),
      severity: params.severity,
    });
  } catch (e) {
    console.error("[Compliance] Failed to write audit log:", e);
  }
}

// ── Log a webhook receipt through the abstraction layer ───────────────────────
export async function logWebhookCompliance(
  event: WebhookEventDTO,
  userId?: string,
): Promise<void> {
  const provider: ComplianceProvider = complianceLabelFor(event.provider);

  await logComplianceAudit({
    actorId: userId ?? "SYSTEM",
    actionType: "WEBHOOK_RECEIVED",
    provider,
    payload: {
      eventType: event.eventType,
      reference: event.reference,
      amount: event.amount,
      currency: event.currency,
      status: event.status,
      userId,
    },
    severity: "INFO",
  });
}

// ── Verification failure handler ──────────────────────────────────────────────
// Uses SELECT FOR UPDATE to prevent concurrent webhook race conditions.
// Auto-blocks user when failedVerificationCount reaches 3 and logs CRITICAL event.
export async function handleVerificationFailure(
  userId: string,
  provider: ComplianceProvider,
  details: Record<string, unknown>,
): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      // Lock the user row for the duration of this transaction
      const locked = await tx
        .select({
          id: users.id,
          failedVerificationCount: users.failedVerificationCount,
          riskRating: users.riskRating,
        })
        .from(users)
        .where(eq(users.id, userId))
        .for("update");

      if (!locked.length) return;

      const current = locked[0];
      const newCount = (current.failedVerificationCount ?? 0) + 1;
      const shouldBlock = newCount >= 3;

      const newRisk: RiskRating = shouldBlock
        ? "BLOCKED"
        : newCount >= 2
        ? "HIGH"
        : "MEDIUM";

      await tx
        .update(users)
        .set({
          failedVerificationCount: newCount,
          riskRating: newRisk,
          updatedAt: new Date(),
        })
        .where(eq(users.id, userId));

      await tx.insert(complianceAuditLogs).values({
        actorId: "SYSTEM",
        actionType: shouldBlock ? "AUTO_BLOCK_TRIGGERED" : "VERIFICATION_FAILURE",
        provider,
        payload: JSON.stringify({
          userId,
          failedCount: newCount,
          autoBlocked: shouldBlock,
          previousRating: current.riskRating,
          newRating: newRisk,
          ...details,
        }),
        severity: shouldBlock ? "CRITICAL" : "WARNING",
      });

      if (shouldBlock) {
        console.warn(
          `[Compliance] 🚨 User ${userId} AUTO-BLOCKED after ${newCount} failed verifications`,
        );
      }
    });
  } catch (e) {
    console.error("[Compliance] handleVerificationFailure error:", e);
  }
}

// ── Risk rating calculator ────────────────────────────────────────────────────
// Called after KYC tier changes. Does NOT downgrade a BLOCKED user.
export async function applyComplianceRisk(userId: string): Promise<void> {
  try {
    const [user] = await db
      .select({
        kycTier: users.kycTier,
        bvnVerified: users.bvnVerified,
        ninVerified: users.ninVerified,
        riskRating: users.riskRating,
      })
      .from(users)
      .where(eq(users.id, userId));

    if (!user) return;
    if (user.riskRating === "BLOCKED") return; // never auto-downgrade a blocked user

    let risk: RiskRating = "LOW";
    if (!user.bvnVerified) {
      risk = "HIGH";
    } else if (!user.ninVerified && (user.kycTier ?? 0) < 2) {
      risk = "MEDIUM";
    }

    await db
      .update(users)
      .set({ riskRating: risk, updatedAt: new Date() })
      .where(eq(users.id, userId));
  } catch (e) {
    console.error("[Compliance] applyComplianceRisk error:", e);
  }
}

// ── Compliance limits middleware ──────────────────────────────────────────────
// Applied before financial routes. Blocks BLOCKED users; passes others.
// Fails OPEN on error (unlike KYC limits which fail closed) because this is
// a supplementary check; the KYC limit check already fails closed.
export const enforceComplianceLimits = async (
  req: any,
  res: any,
  next: any,
): Promise<void> => {
  try {
    const userId: string =
      req.localUser?.id ?? req.user?.claims?.sub ?? req.user?.id ?? "";
    if (!userId) return next();

    const [user] = await db
      .select({ riskRating: users.riskRating })
      .from(users)
      .where(eq(users.id, userId));

    if (user?.riskRating === "BLOCKED") {
      res.status(403).json({
        code: "COMPLIANCE_BLOCKED",
        message:
          "Your account has been suspended pending compliance review. Please contact support@pulsepay.com.ng.",
      });
      return;
    }

    next();
  } catch (e) {
    // Fail OPEN — do not block legitimate users on a transient DB error
    console.error("[Compliance] enforceComplianceLimits error (fail-open):", e);
    next();
  }
};
