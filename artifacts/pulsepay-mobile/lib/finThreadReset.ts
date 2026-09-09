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
  if (started) {
    await input.invalidate().catch(() => {});
    /*
     * And tell the SCREEN, which does not render from the query.
     *
     * Without this the whole reset is invisible: the Fin tab copies the thread into local state
     * once behind a `hydrated` latch and stays mounted for the life of the app, so a refetched
     * empty thread changes nothing on screen. See `onFinThreadReset`.
     *
     * After the invalidate, so a screen that refetches in response finds the new thread rather
     * than racing the old one.
     */
    notifyFinThreadReset();
  }
  return started;
}


/* ── Telling the Fin SCREEN the thread was reset ───────────────────────────────── */

/**
 * Subscribers notified when the server-side thread has actually been closed.
 *
 * ## Why invalidating the query was not enough
 *
 * This is the reason the reset appeared to do nothing even when it worked. The Fin screen does not
 * render from the query — it copies the query into local state exactly once and then owns it:
 *
 *     const hydrated = useRef(false);
 *     useEffect(() => {
 *       if (hydrated.current || !savedQ.data) return;   // ← after the first mount, always returns
 *       hydrated.current = true;
 *       if (savedQ.data.turns?.length) setMessages(turnsToMessages(savedQ.data.turns));
 *     }, [savedQ.data]);
 *
 * That latch exists for a good reason: a reply that lands mid-flight must not be overwritten by a
 * refetch. But Fin is a TAB, so it stays mounted for the life of the app — `hydrated.current` is
 * still true and `messages` still holds yesterday's turns when the customer comes back. So
 * `invalidateQueries` refetched an empty thread, the effect returned early, and the old
 * conversation stayed on screen. The reset was working and invisible.
 *
 * A bus rather than a query-cache convention because the screen's state is genuinely its own: it
 * holds optimistic sends that are not in any query yet. It has to be TOLD, so it can drop the
 * latch as well as the messages.
 *
 * Same shape as `lib/sessionExpiry.ts` and for the same reason — the notifier runs where no
 * component is mounted, so it cannot reach into one.
 */
type FinThreadResetListener = () => void;
const finThreadResetListeners = new Set<FinThreadResetListener>();

export function onFinThreadReset(listener: FinThreadResetListener): () => void {
  finThreadResetListeners.add(listener);
  return () => {
    finThreadResetListeners.delete(listener);
  };
}

/** Announce a completed reset. Never throws — a listener must not break the caller. */
export function notifyFinThreadReset(): void {
  finThreadResetListeners.forEach((fn) => {
    try {
      fn();
    } catch {
      /* A misbehaving screen must not break signing in or unlocking. */
    }
  });
}
