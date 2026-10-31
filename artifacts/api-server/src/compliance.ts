import { db } from "./db";
import { eq, sql } from "drizzle-orm";
import { users } from "@workspace/db";
import { complianceAuditLogs } from "@workspace/db";
import type { WebhookEventDTO } from "./payment/types/dtos.js";
import type { ProviderName } from "./payment/types/IPaymentProvider.js";

export type ComplianceSeverity = "INFO" | "WARNING" | "CRITICAL";
export type ComplianceProvider = "PSB" | "FLUTTERWAVE" | "CARD_PROVIDER" | "VTPASS" | "SYSTEM";

const COMPLIANCE_LABELS: Record<ProviderName, ComplianceProvider> = {
  psb: "PSB",
  flutterwave: "FLUTTERWAVE",
  swerv: "CARD_PROVIDER",
  mock: "SYSTEM",
};

/** Retired providers. Their labels stay so audit rows written while they were live still render. */
const RETIRED_COMPLIANCE_LABELS: Readonly<Record<string, ComplianceProvider>> = {
  vtpass: "VTPASS",
};

export function complianceLabelFor(provider: string | undefined | null): ComplianceProvider {
  if (!provider) return "SYSTEM";
  return COMPLIANCE_LABELS[provider as ProviderName] ?? RETIRED_COMPLIANCE_LABELS[provider] ?? "SYSTEM";
}
export type RiskRating = "LOW" | "MEDIUM" | "HIGH" | "BLOCKED";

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

export async function handleVerificationFailure(
  userId: string,
  provider: ComplianceProvider,
  details: Record<string, unknown>,
): Promise<void> {
  try {
    await db.transaction(async (tx) => {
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

function rowsOf(r: any): any[] {
  return (r?.rows ?? r ?? []) as any[];
}

async function ratingIsManual(userId: string): Promise<boolean> {
  try {
    const r = rowsOf(await db.execute(sql`SELECT risk_rating_source FROM users WHERE id = ${userId}`));
    return r[0]?.risk_rating_source === "manual";
  } catch {
    // Column not migrated yet: behave as before (automatic ratings only).
    return false;
  }
}

/**
 * A rating set by a person (compliance override, fraud review). Marked `manual` so the automatic
 * recalculation leaves it alone, and stamped with who set it and when.
 */
export async function setManualRiskRating(args: {
  userId: string;
  rating: RiskRating;
  setBy: string;
}): Promise<boolean> {
  const r = rowsOf(
    await db.execute(sql`UPDATE users SET risk_rating = ${args.rating}, risk_rating_source = 'manual',
      risk_rating_set_by = ${args.setBy}, risk_rating_set_at = now(), updated_at = now()
      WHERE id = ${args.userId} RETURNING id`),
  );
  return r.length === 1;
}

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
    if (user.riskRating === "BLOCKED") return;
    // A rating a compliance officer set by hand is a decision, not a cache: the automatic
    // recalculation must not quietly replace it. It is released by setting it again by hand.
    if (await ratingIsManual(userId)) return;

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
    // Fail CLOSED. This guard sits on money-out routes; if we cannot read whether the account is
    // blocked, we do not let the money go. (It used to call next() here, so a database blip
    // silently switched compliance blocking off.)
    console.error("[Compliance] enforceComplianceLimits error (fail-closed):", e);
    res.status(503).json({
      code: "COMPLIANCE_CHECK_UNAVAILABLE",
      message: "We couldn't verify your account status right now. Please try again in a moment.",
    });
  }
};
