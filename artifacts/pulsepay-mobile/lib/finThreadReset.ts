/**
 * Fin starts a new conversation after a session expiry.
 *
 * ## Why this is a persisted flag and not a call at the moment of expiry
 *
 * Fin's conversation lives on the SERVER, not on the device — `GET /api/ai/fin/conversation`
 * returns the active thread and the screen replays it on mount. So clearing the client cache
 * is not enough: the next sign-in refetches and the same thread comes back, which is exactly
 * what was reported ("you should come in with new message instead of coming in with old
 * message").
 *
 * The obvious fix — call `POST /api/ai/fin/conversation/new` when the session expires —
 * cannot work. At that moment the session is precisely what has stopped being accepted, so
 * the call would 401. The reset has to happen on the far side of the next sign-in.
 *
 * Hence a flag, written at expiry and consumed after the next successful login. Persisted
 * rather than held in memory because the process often does not survive the gap: a customer
 * whose session expires typically closes the app and comes back later.
 *
 * ## Why it is not in `sessionExpiry.ts`
 *
 * That module is a pure event bus with no imports, deliberately — it is called from
 * `lib/api.ts`, which runs where no component is mounted and must not drag in React, the
 * router or storage. Putting AsyncStorage-backed persistence in it would have coupled the
 * reporting path to a platform module, and did: the first version could not even be loaded
 * by a unit test.
 */
import { PREFERENCE_KEYS, preferenceStore } from './secureStorage';
/*
 * The pure rule lives in finThreadPolicy.ts, which imports nothing — this module pulls in
 * secureStorage and therefore react-native, and anything importing it cannot be unit-tested
 * outside a native runtime. Re-exported so callers have one import site, exactly as appLock.ts
 * re-exports lockPolicy.ts.
 */
export { FIN_FRESH_THREAD_AFTER_MS, shouldStartFreshThreadAfterAbsence } from './finThreadPolicy';

/** Record when the app left the foreground, so the gap can be measured on return. */
export async function markFinAwaySince(now: number = Date.now()): Promise<void> {
  try {
    await preferenceStore.set(PREFERENCE_KEYS.finAwaySince, String(now));
  } catch {
    // Bookkeeping. A failure costs one stale thread, never a broken app.
  }
}

/**
 * Read and clear the departure stamp.
 *
 * Cleared on read because it describes ONE absence. Leaving it behind would make every
 * subsequent foreground event re-measure the same old gap and reset the thread again.
 */
export async function consumeFinAwaySince(): Promise<number | null> {
  try {
    const raw = await preferenceStore.get(PREFERENCE_KEYS.finAwaySince);
    if (!raw) return null;
    await preferenceStore.remove(PREFERENCE_KEYS.finAwaySince);
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Record that the next opportunity should begin a fresh Fin thread. */
export async function markFinNeedsFreshThread(): Promise<void> {
  try {
    await preferenceStore.set(PREFERENCE_KEYS.finFreshThreadPending, '1');
  } catch {
    // A receipt-keeping failure must not break signing out. Fin keeping its old thread is
    // a cosmetic regression; a logout that throws is not.
  }
}

/**
 * Read and clear the flag, atomically enough for one device.
 *
 * Cleared before the caller acts on it rather than after, so a failed reset does not leave
 * the flag set and re-fire on every subsequent sign-in.
 */
export async function consumeFinFreshThreadFlag(): Promise<boolean> {
  try {
    const pending = await preferenceStore.get(PREFERENCE_KEYS.finFreshThreadPending);
    if (pending !== '1') return false;
    await preferenceStore.remove(PREFERENCE_KEYS.finFreshThreadPending);
    return true;
  } catch {
    return false;
  }
}


/**
 * Spend the flag, if it is set: close the server-side thread and drop the cached copy.
 *
 * ## Why this is not just called from sign-in any more
 *
 * It used to live inline in `settleAfterSignIn`, which means the ONLY way a pending reset could
 * ever be spent was a sign-in. That was the second half of the reported bug: after a long
 * absence with a live session there is no sign-in — the app lock lifts and the customer is
 * straight back on the Fin tab — so a flag set by an absence would have sat unspent for ever
 * while the old thread rendered on top of it.
 *
 * Extracted so both callers use one implementation:
 *
 *   • `settleAfterSignIn` — after any of the four sign-in completions.
 *   • the foreground / cold-start absence checks — where no sign-in happens at all.
 *
 * `post` and `invalidate` are injected rather than imported. This module is deliberately
 * dependency-light: `lib/api.ts` reports session expiry INTO this area of the code, and importing
 * it back would make a cycle. It also keeps the whole thing unit-testable with two spies.
 *
 * Never throws, and never awaits the reset for its own sake. A fresh assistant thread is a
 * nicety; a sign-in or a foreground transition that fails because the AI service is down is not.
 */
export async function resetFinThreadIfFlagged(input: {
  post: () => Promise<unknown>;
  invalidate: () => Promise<unknown>;
}): Promise<boolean> {
  if (!(await consumeFinFreshThreadFlag())) return false;

  /*
   * The flag is consumed either way — see `consumeFinFreshThreadFlag`. So a failure here costs
   * one stale thread rather than a reset that retries on every future sign-in for ever.
   */
  const started = await input.post().then(() => true).catch(() => false);

  /*
   * Only drop the cache once the server has actually closed the thread.
   *
   * Without this the reset can lose a race it appears to have won: the Fin screen fetches
   * ['ai','fin','conversation'] on mount, and a customer who taps Fin immediately can have that
   * GET in flight while the POST lands — so the old turns render anyway and the fix looks like it
   * did nothing.
   */
  if (started) await input.invalidate().catch(() => {});
  return started;
}
