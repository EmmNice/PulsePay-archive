/**
 * One place that knows the session has died, and one place that reacts to it.
 *
 * ## The gap this fills
 *
 * There were three ways a dead session could be discovered and only two of them did
 * anything:
 *
 *   1. COLD START — `AuthContext.initAuth` calls `GET /api/auth/me`, and a genuine 401
 *      clears the stored session, so `app/index.tsx` redirects to login. Correct.
 *   2. WHILE THE APP LOCK IS UP — the password unlock returns `SESSION_IDLE_EXPIRED`,
 *      `AppLockGate` logs out and replaces to login. Correct.
 *   3. ANY OTHER MID-SESSION 401 — nothing. `lib/api.ts` refreshed once, retried once,
 *      then threw. There was no global handler at all.
 *
 * Case 3 is the one a customer actually meets. They background the app on the Bills
 * screen, the session expires, they come back, tap something, and get a red error on a
 * screen they can no longer use — with no sign-in prompt and no way out but killing the
 * app. Every subsequent tap fails the same way, because nothing ever concluded that the
 * session was gone.
 *
 * So this module is the seam: `lib/api.ts` reports, exactly one subscriber reacts.
 *
 * ## Why a module and not a React context
 *
 * `lib/api.ts` is imported by hooks, screens and background helpers, and it must not
 * import React or the router — it is called from places where no component is mounted.
 * A process-local notifier keeps the reporting side free of both, the same way
 * `lockSuppression.ts` does for the lock. The reacting side lives in `AuthContext`,
 * which is the only thing that already owns both `logout()` and navigation.
 *
 * ## The de-duplication is load-bearing
 *
 * A returning customer's screen fires several queries at once — wallet, transactions,
 * cards, notifications. When the session is dead they ALL 401, within milliseconds. Left
 * alone that is five logouts and five `router.replace` calls, and expo-router does not
 * enjoy being told to replace the stack five times while the previous replace is still
 * settling. `notifySessionExpired` therefore fires the listeners at most once until
 * `resetSessionExpiryLatch` is called on the next successful sign-in.
 */

type SessionExpiredListener = () => void;

const listeners = new Set<SessionExpiredListener>();

/** True once expiry has been announced, until the next successful sign-in. */
let announced = false;

/**
 * Report that the server has rejected this session.
 *
 * Safe to call from anywhere and as often as the caller likes — see the note above on
 * de-duplication. Callers do not need to know whether anybody is listening.
 */
export function notifySessionExpired(): void {
  if (announced) return;
  announced = true;
  listeners.forEach((fn) => {
    try {
      fn();
    } catch {
      /*
       * A listener that throws must not stop the others, and must not propagate back into
       * the request that discovered the expiry — that request has its own error to report
       * and this is a side effect of it.
       */
    }
  });
}

/** True when expiry has already been announced and not yet reset. */
export function sessionExpiryAnnounced(): boolean {
  return announced;
}

/**
 * Arm the latch again, on a successful sign-in.
 *
 * Without this a customer who signed back in would be immune to the NEXT expiry for the
 * lifetime of the process — the latch would still be closed from last time.
 */
export function resetSessionExpiryLatch(): void {
  announced = false;
}

/** Subscribe. Returns an unsubscribe function. */
export function onSessionExpired(fn: SessionExpiredListener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Test-only: drop listeners and re-arm, so one test cannot leak state into the next. */
export function __resetSessionExpiry(): void {
  listeners.clear();
  announced = false;
}


