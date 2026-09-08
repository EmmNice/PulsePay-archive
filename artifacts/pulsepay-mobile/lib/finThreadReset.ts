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

/** Record that the next sign-in should begin a fresh Fin thread. */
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
