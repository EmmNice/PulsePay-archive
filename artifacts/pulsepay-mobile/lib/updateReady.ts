/**
 * "A newer version is downloaded" — announced from the root layout, rendered on the Home tab.
 *
 * ## Why this bus exists
 *
 * `useOtaUpdates` runs in `app/_layout.tsx`, because the check has to start once per launch and the
 * root is the only place that happens. The prompt has to appear on the Home tab, because that is
 * where a customer is looking and — crucially — because an overlay at the root would sit on top of
 * every screen including a PIN keypad. A pill that can cover the `0` key is a worse bug than the one
 * it is fixing; that exact row has already been hidden twice by other means.
 *
 * So the state is produced in one tree position and consumed in another that is not a descendant of
 * it in any useful sense. Same shape as `lib/finThreadReset.ts` and `lib/sessionExpiry.ts`, and
 * chosen for the same reason: a module-level notifier is the honest way to connect two places that
 * are not in a parent/child relationship, and it is a great deal less machinery than threading a
 * context through every screen for one boolean.
 *
 * ## Why a boolean is kept here rather than only broadcast
 *
 * The Home tab is not necessarily mounted when the download finishes — the customer might be on
 * Cards, or the download might land before the tabs render at all. An event alone would be missed,
 * and the prompt would never appear until the next download. `isUpdateReady()` lets a screen that
 * mounts later read the state it slept through, which is the difference between a prompt that works
 * and one that works only if the timing happens to suit it.
 *
 * It is deliberately NOT reset anywhere. The flag means "a bundle is on disk waiting for a restart",
 * and that stays true until the app restarts — at which point this module is re-initialised to
 * `false` along with the rest of the JS context, which is exactly right.
 */
type UpdateReadyListener = () => void;

const listeners = new Set<UpdateReadyListener>();
let updateReady = false;

/** True when a newer bundle is downloaded and waiting for a restart. */
export function isUpdateReady(): boolean {
  return updateReady;
}

export function onUpdateReady(listener: UpdateReadyListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Record and announce that a bundle has been downloaded.
 *
 * Idempotent: a second call with the flag already set notifies nobody, so a foreground check that
 * re-reports the same pending bundle cannot re-show a prompt the customer has already dismissed.
 */
export function notifyUpdateReady(): void {
  if (updateReady) return;
  updateReady = true;
  listeners.forEach((fn) => {
    try {
      fn();
    } catch {
      /* A misbehaving screen must not break the update check. */
    }
  });
}

/** Test seam only. Never call this from app code — see the note above on why nothing resets it. */
export function __resetUpdateReadyForTests(): void {
  updateReady = false;
  listeners.clear();
}
