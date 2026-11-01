import type { Express } from "express";

import { securityGateRuleFor } from "../security/gate.js";
import { getClientIp } from "../securityTelemetry.js";
import {
  CHALLENGE_HEADER,
  confirmChallenge,
  consumeChallenge,
  getChallenge,
  livenessAvailable,
  requireVerification,
  startChallenge,
  VerificationError,
  verificationRequiredBody,
  type VerificationReason,
} from "./verification.js";

/*
 * HTTP side of the identity-verification service (identity/verification.ts).
 *
 *   identityCheck(...)        route middleware: "this action needs a face check first". Answers 428
 *                             IDENTITY_VERIFICATION_REQUIRED with a challenge id; the app shows the
 *                             face-check sheet and re-sends the same request with X-Identity-Challenge.
 *   sessionRiskGate()         a sign-in that looked risky: the customer can sign in and look around,
 *                             but the first money-out or sensitive change asks for the face check.
 *   /api/identity/verification/:id[/start|/confirm]   the sheet's three calls.
 *
 * Every check is skipped (the request continues under the existing controls) when a face check can't
 * run for this customer, so nobody is ever stuck behind a check they can't take.
 */

const userOf = (req: any): string | undefined => req.localUser?.id ?? req.session?.userId ?? undefined;

/**
 * Require a passed, unspent face check for this exact action. `purpose` binds the pass to it, so a
 * pass for "change phone to 0803…" can't be used to change it to a different number or to pay.
 */
export function identityCheck(
  reason: VerificationReason,
  purposeOf: (req: any) => string | null,
  opts: { when?: (req: any) => boolean | Promise<boolean> } = {},
) {
  return async (req: any, res: any, next: any): Promise<void> => {
    try {
      const userId = userOf(req);
      if (!userId) return next();
      // A face check already passed and spent in THIS request (the risky-sign-in gate ahead of this
      // route): the same live face covers this action too, so the customer is never asked twice.
      if (req.identityVerified) return next();
      if (opts.when && !(await opts.when(req))) return next();
      const purpose = purposeOf(req);
      if (!purpose) return next();
      if (!(await livenessAvailable(userId))) return next();
      const presented = String(req.headers?.[CHALLENGE_HEADER] ?? "").trim();
      if (presented && (await consumeChallenge(userId, presented, purpose))) {
        req.identityVerified = { reason, challengeId: presented };
        return next();
      }
      const c = await requireVerification(userId, reason, purpose, { sessionId: req.session?.id ?? null });
      res.status(428).json(verificationRequiredBody(c));
    } catch (err: any) {
      console.error(`[IdentityCheck] ${reason} failed closed: ${err?.message ?? err}`);
      res.status(503).json({ code: "IDENTITY_VERIFICATION_UNAVAILABLE", message: "We couldn't confirm it's you right now. Please try again shortly." });
    }
  };
}

/** Mark this session as needing a face check before money-out or sensitive changes. */
export function flagSessionForVerification(req: any, reason: VerificationReason): void {
  if (req.session) req.session.identityStepUp = { reason, at: Date.now() };
}

/**
 * For sessions flagged by `flagSessionForVerification`. Uses the same route list as the security
 * restriction gate (money-out and sensitive changes); everything else works normally. One pass
 * clears the flag for the rest of the session.
 */
export function sessionRiskGate() {
  return async (req: any, res: any, next: any): Promise<void> => {
    const flag = req.session?.identityStepUp;
    if (!flag) return next();
    const rule = securityGateRuleFor(req.method, req.originalUrl ?? req.url ?? "");
    if (!rule) return next();
    const userId = req.session?.userId;
    if (!userId) return next();
    try {
      if (!(await livenessAvailable(userId))) return next();
      const purpose = `session:${req.session.id}`;
      const presented = String(req.headers?.[CHALLENGE_HEADER] ?? "").trim();
      if (presented && (await consumeChallenge(userId, presented, purpose))) {
        delete req.session.identityStepUp;
        req.identityVerified = { reason: flag.reason, challengeId: presented };
        return next();
      }
      const c = await requireVerification(userId, flag.reason as VerificationReason, purpose, { sessionId: req.session.id });
      res.status(428).json(verificationRequiredBody(c));
    } catch (err: any) {
      console.error(`[SessionRiskGate] failed closed: ${err?.message ?? err}`);
      res.status(503).json({ code: "IDENTITY_VERIFICATION_UNAVAILABLE", message: "We couldn't confirm it's you right now. Please try again shortly." });
    }
  };
}

export function registerVerificationRoutes(
  app: Express,
  deps: { isAuthenticated: any; limiter: any; publicOrigin: () => string },
): void {
  const send = (res: any, e: any, fallback: string) => {
    if (e instanceof VerificationError) { res.status(e.status).json({ code: e.code, message: e.message }); return; }
    console.error(`[IdentityVerification] ${fallback}: ${e?.code ?? ""} ${e?.message ?? e}`);
    res.status(503).json({ code: "IDENTITY_VERIFICATION_UNAVAILABLE", message: "The face check isn't available right now. Please try again shortly." });
  };
  const view = (c: any) => ({
    id: c.id, reason: c.reason, status: c.status, attemptsLeft: Math.max(0, c.maxAttempts - c.attempts), expiresAt: c.expiresAt,
  });

  app.get("/api/identity/verification/:id", deps.isAuthenticated, async (req: any, res) => {
    const c = await getChallenge(userOf(req)!, String(req.params.id)).catch(() => null);
    if (!c) { res.status(404).json({ code: "CHALLENGE_NOT_FOUND", message: "This check has finished." }); return; }
    res.json(view(c));
  });

  app.post("/api/identity/verification/:id/start", deps.isAuthenticated, deps.limiter, async (req: any, res) => {
    try {
      const out = await startChallenge(userOf(req)!, String(req.params.id), deps.publicOrigin());
      res.status(201).json(out);
    } catch (e) { send(res, e, "start failed"); }
  });

  app.post("/api/identity/verification/:id/confirm", deps.isAuthenticated, deps.limiter, async (req: any, res) => {
    try {
      const c = await confirmChallenge(userOf(req)!, String(req.params.id));
      if (c.outcome === "PENDING") { res.status(202).json({ ...view(c), outcome: "PENDING" }); return; }
      if (c.outcome === "FAILED") {
        const left = Math.max(0, c.maxAttempts - c.attempts);
        res.status(401).json({
          ...view(c), outcome: "FAILED", code: left > 0 ? "FACE_CHECK_FAILED" : "FACE_CHECK_FAILED_FINAL",
          message: left > 0
            ? `We couldn't confirm it was you. ${left} ${left === 1 ? "try" : "tries"} left. Use good light and face the camera.`
            : "We couldn't confirm it was you, so nothing was changed. You can start the action again for a new check.",
        });
        return;
      }
      res.json({ ...view(c), outcome: "PASSED" });
    } catch (e) { send(res, e, "confirm failed"); }
  });
  void getClientIp;
}
