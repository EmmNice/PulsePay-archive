/**
 * When Fin should begin a new conversation — pure decisions, no platform dependencies.
 *
 * Deliberately imports nothing, for the same reason `lockPolicy.ts` does: `finThreadReset.ts`
 * needs `secureStorage`, which reaches `react-native`, and React Native ships Flow-typed source a
 * plain bundler cannot parse — so anything importing it is untestable outside a native runtime.
 * The rule that decides whether a conversation is stale is the part most worth testing, so it
 * lives here where a test can reach it.
 *
 * ## Why absence, and not session expiry
 *
 * Tying the reset to session expiry alone was not enough, and it is worth stating plainly because
 * it made a correct fix look like no fix at all.
 *
 * The customer session is `rolling: true` with a **7-day** maxAge (see the api-server's
 * sessionLifetime.ts). And the app lock describes itself as "a privacy gate over an
 * already-authenticated session ... the session cookie stays valid while locked". So somebody who
 * leaves the app for five hours and comes back to a fingerprint prompt has had **no session
 * expiry at all** — they were never signed out, and nothing in the expiry path runs.
 *
 * But from where they are standing, being asked for a fingerprint or a password IS the session
 * having ended. There is no way to tell a lock screen from a re-login, and no reason they should
 * have to. Reported as: "when my session expires like I login passwords or biometric it should
 * open new chat instead of coming in with old chat."
 *
 * So the trigger is the thing the customer actually experiences — a long gap — and expiry becomes
 * one way of arriving at it rather than the only one.
 */

/**
 * How long away from the app starts a new conversation.
 *
 * ## Why thirty minutes
 *
 * Long enough that it never fires on the things that are not a new visit: switching to another app
 * to copy a meter number, taking a call, answering a message, the OS briefly reporting `inactive`
 * for the notification shade. Short enough to match "many minutes and hour out from the app",
 * which is how the case was described.
 *
 * A financial question resumed after half an hour is a new question. Anything shorter risks
 * discarding a conversation somebody stepped out of the middle of — which is the failure that
 * costs more than a stale thread does.
 */
export const FIN_FRESH_THREAD_AFTER_MS = 30 * 60_000;

/**
 * Whether a gap away from the app is long enough to start a new conversation.
 *
 * A null or nonsensical gap is NOT a reason to reset: absence has to be proven, not assumed, or a
 * device with a wandering clock would discard the thread at random.
 */
export function shouldStartFreshThreadAfterAbsence(
  awaySinceMs: number | null,
  now: number = Date.now(),
): boolean {
  if (awaySinceMs === null || !Number.isFinite(awaySinceMs)) return false;
  const away = now - awaySinceMs;
  if (away < 0) return false;
  return away >= FIN_FRESH_THREAD_AFTER_MS;
}
