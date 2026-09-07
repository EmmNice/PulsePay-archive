/**
 * Server-side fraud enforcement for money-moving routes.
 *
 * Deliberately a separate concern from `enforceKycLimits` (is this within the
 * customer's allowance?) and `enforceComplianceLimits` (is this customer
 * blocked?). This asks a third question those two never asked: does this payment
 * look like it is being made by the account's owner, for a purpose they intended?
 */

import { eq } from "drizzle-orm";
import { users } from "@workspace/db";
import { db } from "./../db";
import { assess, gatherContext, recordAlert, type Assessment } from "./engine";
import { logComplianceAudit } from "../compliance";
import { logSecurityEvent, getClientIp } from "../securityTelemetry";

/** Pull the destination out of whichever shape the route uses. */
function readCounterparty(body: any): string | null {
  return (
    body?.accountNumber ??
    body?.recipientAccountNumber ??
    body?.toUserId ??
    body?.cardId ??
    null
  );
}

/**
 * The card this request is about, if any.
 *
 * Only card routes carry one. A blocked bank transfer has no card to protect, and
 * freezing an unrelated card because a transfer looked odd would punish the
 * customer for something the card had no part in.
 */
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

/**
 * Assess a payment and refuse it if the score is high enough.
 *
 * `action` labels the route so an investigator can tell an airtime purchase from
 * a bank transfer without reverse-engineering the amount.
 *
 * `resolveAmount` overrides how the amount is read from the request. Most routes
 * pass a client-stated figure straight through to the debit, so the default
 * (`readAmount`, reading `body.amount`/`body.amountNgn`) is correct for them. Data
 * bundles are the exception: the price is looked up from the provider's catalogue
 * server-side (see the comment in dataPlans.ts on why the client's stated amount
 * is never trusted for pricing), so the request body carries no reliable amount at
 * all — sometimes none, sometimes one the client made up. Scoring against
 * `readAmount` there either sees nothing (web, which never sends the field, so
 * fraud scoring silently no-ops on every data purchase) or a figure the caller
 * fabricated to keep their velocity/amount signals looking small while actually
 * buying the most expensive bundle on the network (mobile, which still sends the
 * now-ignored field). A route with priced-server-side goods supplies its own
 * resolver so the engine scores what will actually be charged.
 */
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
        // The amount could not be determined ahead of the handler (e.g. the
        // catalogue lookup failed). That is the handler's failure to report, not
        // the fraud engine's — proceed unscored rather than surface a confusing
        // error from the wrong layer. The handler will fail its own lookup and
        // respond appropriately.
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

      // Both REVIEW and BLOCK go to the compliance trail. A suspicious payment
      // that was allowed is exactly what an investigator needs to find later, and
      // previously nothing recorded it at all.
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
        // Allowed, but now on the record and visible in the admin queue.
        console.warn(
          `[Fraud] REVIEW score=${assessment.score} user=${userId} action=${action} rules=${assessment.fired.map((r) => r.code).join(",")}`,
        );
        return next();
      }

      // ── BLOCK ──────────────────────────────────────────────────────────────
      // Escalate the persisted risk rating. This is what makes the decision stick
      // across requests: the middleware is not re-run inside the money
      // transaction, so two simultaneous payments can both be assessed against the
      // same history. Persisting HIGH means the next attempt starts from a worse
      // position, and a human decides when it is cleared.
      //
      // Never downgrade an already-BLOCKED user, and never auto-escalate to
      // BLOCKED: full suspension of a customer's account is an admin decision, not
      // something a heuristic should do unattended.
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

      /*
       * ── Card protection ────────────────────────────────────────────────────
       *
       * A blocked card transaction means we believe this card may be compromised.
       * Refusing this one request while leaving the card spendable elsewhere is not
       * protection, so the card is FROZEN at the issuer as well.
       *
       * Freeze, never terminate. Termination at the issuer is an irreversible DELETE,
       * and a heuristic must not destroy a customer's payment instrument — a false
       * positive would be unrecoverable. Freezing is reversible by a human who has
       * looked at the evidence.
       *
       * Deliberately not awaited in a way that can delay the refusal: the customer
       * gets their answer immediately, and the freeze is recorded and reconciled
       * independently. It carries FRAUD_ENGINE as the reason, so the customer
       * cannot simply unfreeze it from the session that triggered the alert.
       */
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

      // The customer is told the payment was stopped and how to resolve it, but
      // NOT which rules fired or what the thresholds are. Publishing the rules
      // tells someone testing the account exactly how to stay under them.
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
