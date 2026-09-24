export const ABSOLUTE_SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

export interface AbsoluteLifetimeDecision {
  expired: boolean;
  stampIssuedAt: number | null;
}

export function assessAbsoluteLifetime(
  issuedAt: number | null | undefined,
  now: number,
  lifetimeMs: number = ABSOLUTE_SESSION_LIFETIME_MS,
): AbsoluteLifetimeDecision {
  if (typeof issuedAt !== "number" || !Number.isFinite(issuedAt)) {
    return { expired: false, stampIssuedAt: now };
  }
  if (issuedAt > now) {
    return { expired: false, stampIssuedAt: now };
  }
  if (now - issuedAt >= lifetimeMs) {
    return { expired: true, stampIssuedAt: null };
  }
  return { expired: false, stampIssuedAt: null };
}

export function enforceAbsoluteSessionLifetime(req: any, res: any, next: any) {
  const session = req.session;
  if (!session) return next();

  const authenticated = !!session.userId || !!session.passport?.user;
  if (!authenticated) {
    if (typeof session.issuedAt !== "number") session.issuedAt = Date.now();
    return next();
  }

  const decision = assessAbsoluteLifetime(session.issuedAt, Date.now());

  if (decision.expired) {
    const userId = session.userId;
    session.destroy((err: unknown) => {
      if (err) {
        console.error("[Session] Failed to destroy an over-age session:", err);
      }
      console.log(`[Session] Absolute lifetime reached for user ${userId} — re-authentication required`);
      res.status(401).json({
        code: "SESSION_EXPIRED",
        message: "For your security, please sign in again.",
      });
    });
    return;
  }

  if (decision.stampIssuedAt !== null) session.issuedAt = decision.stampIssuedAt;
  return next();
}
