/**
 * Deliberate, scoped suspension of the app lock.
 *
 * ## Why this is needed
 *
 * Some flows REQUIRE the customer to leave the app and come back. Device
 * verification is the clearest case: we email a 6-digit code and then ask them to
 * type it, which means switching to their mail app and returning. The app lock
 * cannot tell that departure apart from any other, so with the default
 * "lock immediately" setting the customer came back to a lock screen sitting on
 * top of a half-filled OTP form — and after unlocking, the code they went to
 * fetch was still not entered. On a device with no biometrics enrolled, unlocking
 * needs the account password, which is a genuinely circular dead end during the
 * one flow whose entire purpose is proving the device.
 *
 * ## Why a counter and not a boolean
 *
 * Suppressions nest. An OTP screen can hold one while a picker it opened holds
 * another, and whichever releases first must not re-arm the lock underneath the
 * other. A counter only re-arms when the last holder releases.
 *
 * ## Why this is not a security hole
 *
 * The suppression is process-local and dies with the process, so it cannot be
 * persisted, replayed, or set by anything but our own screens. It is also
 * strictly narrower than what it replaces: before this existed the OTP screens
 * had no way to survive a round trip to the mail app at all, so the practical
 * alternative customers were driven to was turning the lock off entirely in
 * Settings. A scoped, temporary, in-memory suspension around one flow is a much
 * smaller exposure than a permanently disabled lock.
 *
 * Crucially it suppresses the PRIVACY gate only. The session cookie, the
 * transaction-PIN gate and every server-side authorisation check are untouched —
 * no money can move because a lock overlay was suppressed.
 */

let holders = 0;
const listeners = new Set<(suppressed: boolean) => void>();

function notify() {
  const suppressed = holders > 0;
  listeners.forEach((fn) => {
    try {
      fn(suppressed);
    } catch {
      // A misbehaving listener must not break lock bookkeeping.
    }
  });
}

/** True while at least one caller is holding a suspension. */
export function isLockSuppressed(): boolean {
  return holders > 0;
}

/**
 * Suspend the lock, returning the release function.
 *
 * The returned function is idempotent: calling it twice does not decrement
 * twice. React cleanups can and do run more than once (Strict Mode double-
 * invokes effects), and an over-decrement would leave the counter negative and
 * silently disable the suspension for an unrelated screen.
 */
export function suppressAppLock(): () => void {
  holders += 1;
  notify();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders = Math.max(0, holders - 1);
    notify();
  };
}

/** Subscribe to suppression changes. Returns an unsubscribe function. */
export function onLockSuppressionChange(fn: (suppressed: boolean) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Test-only: drop all holders so one test cannot leak state into the next. */
export function __resetLockSuppression(): void {
  holders = 0;
  listeners.clear();
}
