/**
 * An ABSOLUTE ceiling on how long one session may live.
 *
 * ## The gap this closes
 *
 * The customer session is configured `rolling: true` with a 7-day `maxAge`, so
 * every request pushes the expiry another week out. That is the right behaviour
 * for a customer who uses the app regularly — nobody wants to be signed out of
 * their bank mid-week — but on its own it means the session has NO maximum age.
 * A cookie exfiltrated once (malware on the handset, a backup, a shared browser
 * profile, a proxy that logged a request) stays valid indefinitely as long as it
 * is used at least once every seven days. The legitimate owner never sees a
 * re-authentication prompt, so there is no moment at which the theft is
 * naturally undone.
 *
 * Rolling expiry answers "has this session been abandoned". It cannot answer
 * "has this session been alive too long to still be trusted". This does.
 *
 * ## The policy
 *
 * A session is refused `ABSOLUTE_SESSION_LIFETIME_MS` after it was created,
 * regardless of activity. The clock starts at the point the session id was
 * issued — and because `regenerateSession()` runs on every successful
 * authentication (see the session-fixation note in localAuth.ts), a fresh id and
 * therefore a fresh clock is issued at sign-in. So in practice this is measured
 * from authentication, which is what it should be.
 *
 * 30 days: long enough that a regularly-active customer meets it roughly monthly
 * rather than weekly, short enough to bound the value of a stolen cookie.
 *
 * ## Why the timestamp is trustworthy
 *
 * It lives in the SERVER-SIDE session record (Postgres, via connect-pg-simple),
 * not in the cookie. The client holds only a signed session id and cannot see or
 * alter `issuedAt`. A caller who deletes their cookie does not extend anything —
 * they get a new session and have to log in again, which is the same outcome.
 *
 * A session with no `issuedAt` is stamped rather than destroyed: those are the
 * sessions that already existed when this shipped, and signing every customer
 * out on deploy is a cost with no security benefit — an existing session is
 * already reachable by whoever holds it, and dating it from now still bounds it.
 */

/** 30 days. */
export const ABSOLUTE_SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

export interface AbsoluteLifetimeDecision {
  /** Refuse and destroy the session. */
  expired: boolean;
  /** Persist this as the session's issue time (first sight of an unstamped session). */
  stampIssuedAt: number | null;
}

/**
 * The pure decision, so it can be tested without an HTTP server or a store.
 *
 * @param issuedAt epoch ms the session id was issued, or null/undefined if unstamped.
 * @param now      epoch ms.
 */
export function assessAbsoluteLifetime(
  issuedAt: number | null | undefined,
  now: number,
  lifetimeMs: number = ABSOLUTE_SESSION_LIFETIME_MS,
): AbsoluteLifetimeDecision {
  if (typeof issuedAt !== "number" || !Number.isFinite(issuedAt)) {
    // Pre-existing or freshly created session — start its clock now.
    return { expired: false, stampIssuedAt: now };
  }
  /*
   * A future timestamp cannot have come from this middleware. Rather than trust
   * it (which would grant an unbounded lifetime) or expire it (which would lock
   * a customer out over a clock skew), re-stamp it to now. That bounds the
   * session without a spurious sign-out.
   */
  if (issuedAt > now) {
    return { expired: false, stampIssuedAt: now };
  }
  if (now - issuedAt >= lifetimeMs) {
    return { expired: true, stampIssuedAt: null };
  }
  return { expired: false, stampIssuedAt: null };
}

/**
 * Express middleware. Mount immediately AFTER the session middleware.
 *
 * Only sessions that actually carry an identity are expired. An anonymous
 * session holds nothing worth bounding, and destroying it would break the
 * pre-authentication `pendingReactivation` marker — the device-verification step
 * legitimately spans two requests before `userId` is ever set.
 */
export function enforceAbsoluteSessionLifetime(req: any, res: any, next: any) {
  const session = req.session;
  if (!session) return next();

  const authenticated = !!session.userId || !!session.passport?.user;
  if (!authenticated) {
    // Stamp it anyway, so the clock starts before authentication rather than
    // being reset by it. `regenerateSession()` on login issues a new id and a
    // new stamp regardless.
    if (typeof session.issuedAt !== "number") session.issuedAt = Date.now();
    return next();
  }

  const decision = assessAbsoluteLifetime(session.issuedAt, Date.now());

  if (decision.expired) {
    const userId = session.userId;
    session.destroy((err: unknown) => {
      if (err) {
        // The store failed. Refuse anyway: continuing would serve the request on
        // a session we have already judged too old, and failing closed is the
        // only safe direction for a credential decision.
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
