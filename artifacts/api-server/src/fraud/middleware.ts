import { eq } from "drizzle-orm";
import { users } from "@workspace/db";
import { db } from "./../db";
import { assess, gatherContext, recordAlert, type Assessment } from "./engine";
import { logComplianceAudit } from "../compliance";
import { logSecurityEvent, getClientIp } from "../securityTelemetry";

function readCounterparty(body: any): string | null {
  return (
    body?.accountNumber ??
    body?.recipientAccountNumber ??
    body?.toUserId ??
    body?.cardId ??
    null
  );
}

function readCardId(req: any): string | null {
  const fromParams = req.params?.cardId;
  const fromBody = req.body?.cardId;
  const candidate = typeof fromParams === "string" ? fromParams : typeof fromBody === "string" ? fromBody : null;
  return candidate && candidate.trim() ? candidate.trim() : null;
}

function readAmount(body: any): number {
  const raw = body?.amount ?? body?.amountNgn;
  const parsed = parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : NaN;
}

export function enforceFraudControls(
  action: string,
  resolveAmount: (req: any) => Promise<number> | number = (req: any) => readAmount(req?.body),
) {
  return async (req: any, res: any, next: any): Promise<void> => {
    let assessment: Assessment | null = null;
    try {
      const userId: string = req.localUser?.id ?? req.user?.claims?.sub ?? req.user?.id ?? "";
      if (!userId) return next();

      let amount: number;
      try {
        amount = await resolveAmount(req);
      } catch (resolveErr: any) {
        console.error(`[Fraud] Could not resolve amount for ${action} (proceeding unscored):`, resolveErr?.message);
        return next();
      }
      if (!Number.isFinite(amount) || amount <= 0) return next();

      const context = await gatherContext({
        userId,
        action,
        amount,
        counterparty: readCounterparty(req.body),
        ipAddress: getClientIp(req),
      });

      assessment = assess(context);

      if (assessment.decision === "ALLOW") return next();

      const alertId = await recordAlert(assessment);

      await logComplianceAudit({
        actorId: userId,
        actionType: assessment.decision === "BLOCK" ? "FRAUD_BLOCK" : "FRAUD_REVIEW",
        provider: "SYSTEM",
        payload: {
          alertId,
          action,
          amount,
          score: assessment.score,
          rules: assessment.fired.map((r) => r.code),
        },
        severity: assessment.decision === "BLOCK" ? "CRITICAL" : "WARNING",
      });

      if (assessment.decision === "REVIEW") {
        console.warn(
          `[Fraud] REVIEW score=${assessment.score} user=${userId} action=${action} rules=${assessment.fired.map((r) => r.code).join(",")}`,
        );
        /*
         * A payment the engine is unsure about: instead of letting it through unchecked, ask the
         * account holder for a quick face check (identity/verification.ts), bound to this exact
         * payment (action, amount, counterparty), so the pass can't be reused for another one.
         * Customers without a verified BVN/NIN to check against continue as before.
         */
        const verify = await import("../identity/verification.js");
        // Already face-checked in this request (risky-sign-in gate): one check covers the payment.
        if ((req as any).identityVerified) return next();
        if (await verify.livenessAvailable(userId)) {
          const purpose = `txn:${action}:${amount.toFixed(2)}:${readCounterparty(req.body) ?? "-"}`;
          const presented = String(req.headers?.[verify.CHALLENGE_HEADER] ?? "").trim();
          if (presented && (await verify.consumeChallenge(userId, presented, purpose))) return next();
          const c = await verify.requireVerification(userId, "HIGH_RISK_TRANSACTION", purpose, {
            context: { action, amount, score: assessment.score, rules: assessment.fired.map((r) => r.code), alertId },
            sessionId: req.session?.id ?? null,
          });
          res.status(428).json(verify.verificationRequiredBody(c));
          return;
        }
        return next();
      }

      try {
        const [current] = await db
          .select({ riskRating: users.riskRating })
          .from(users)
          .where(eq(users.id, userId));
        if (current?.riskRating !== "BLOCKED") {
          await db
            .update(users)
            .set({ riskRating: "HIGH", updatedAt: new Date() })
            .where(eq(users.id, userId));
        }
      } catch (e: any) {
        console.error("[Fraud] Could not escalate risk rating:", e?.message);
      }

      logSecurityEvent("fraud_block", {
        userId,
        endpoint: req.originalUrl ?? action,
        severity: "critical",
        details: `score=${assessment.score} rules=${assessment.fired.map((r) => r.code).join(",")}`,
      });

      const frozenCardId = readCardId(req);
      if (frozenCardId) {
        void (async () => {
          try {
            const cardLifecycle = await import("../cards/lifecycle");
            const result = await cardLifecycle.transition({
              cardId: frozenCardId,
              action: "FREEZE",
              actorType: "FRAUD_ENGINE",
              actorId: "FRAUD_ENGINE",
              reason: "FRAUD_ENGINE",
              note: `Automatic protective freeze. Score ${assessment!.score}: ${assessment!.fired.map((r) => r.code).join(", ")}`,
              fraudAlertId: alertId ?? null,
              ipAddress: getClientIp(req),
            });
            logSecurityEvent("card_auto_frozen", {
              userId,
              endpoint: action,
              severity: "high",
              details: `Card ${frozenCardId} frozen by the fraud engine (score ${assessment!.score}). Provider confirmed: ${result.ok}`,
            });
          } catch (e: any) {
            console.error(`[Fraud] Protective card freeze failed for ${frozenCardId}:`, e?.message);
          }
        })();
      }

      console.error(
        `[Fraud] BLOCKED score=${assessment.score} user=${userId} action=${action} rules=${assessment.fired.map((r) => r.code).join(",")}`,
      );

      res.status(403).json({
        code: "TRANSACTION_BLOCKED_RISK",
        message:
          "We've stopped this transaction for your security and our team is reviewing it. " +
          "If this was you, please contact support@pulsepay.com.ng and we'll help straight away.",
        reference: alertId ? `FR-${alertId}` : undefined,
      });
    } catch (e: any) {
      console.error(`[Fraud] Assessment failed for ${action} (fail-open):`, e?.message);
      logSecurityEvent("fraud_engine_error", {
        endpoint: action,
        severity: "high",
        details: e?.message ?? "unknown",
      });
      next();
    }
  };
}
