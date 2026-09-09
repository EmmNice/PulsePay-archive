import { useEffect, useRef, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import * as Updates from 'expo-updates';

import { isUpdateReady, notifyUpdateReady } from '@/lib/updateReady';
import { readLockMode } from '@/lib/appLock';
import { shouldLockAfterBackground } from '@/lib/lockPolicy';

/**
 * Apply over-the-air updates while the app is running, instead of two cold starts later.
 *
 * ## The problem this fixes
 *
 * `app.json` sets `checkAutomatically: ON_LOAD` with `fallbackToCacheTimeout: 0`, so the
 * runtime NEVER blocks the splash on an update: it downloads a new bundle quietly in the
 * background and applies it on the NEXT launch. In practice that means a published update
 * appears only after the customer fully kills the app and reopens it TWICE — once to
 * download, once to run — and "twice, from a cold start" is not something a customer knows
 * to do. The report was exactly that: "I'm on the current build but the update didn't show."
 *
 * So this closes the loop. On launch, and whenever the app returns to the foreground, it
 * asks the server whether a newer bundle exists for this runtime and, if so, fetches it and
 * reloads into it there and then. The download-then-apply still happens; it just no longer
 * waits for a second manual cold start.
 *
 * ## Why it is safe
 *
 *   - `Updates.isEnabled` is false in Expo Go and in dev-client builds, so this is a no-op
 *     during development and only ever runs in a real store/preview build.
 *   - Every call is wrapped: a failed update check must never be the reason the app fails to
 *     start. The fallback is precisely today's behaviour — the update lands on next launch.
 *   - A cooldown stops a background→foreground flurry from checking on every toggle, and an
 *     in-flight guard stops two checks overlapping. After `reloadAsync` the app restarts on
 *     the new bundle, where the next check reports nothing available — so there is no loop.
 */

/** Do not re-check more than once per this window when returning to the foreground. */
const FOREGROUND_CHECK_COOLDOWN_MS = 60_000;

/**
 * An absence long enough to apply a pending update for a customer who has the app lock turned OFF.
 *
 * Applies to `mode: 'never'` only — see the scoping note at the call site, and the test that pins it.
 * Everybody with a lock configured is covered by the lock-is-due condition instead, which is their
 * own chosen delay; this exists so turning the lock off does not also mean never receiving an update.
 */
const LONG_ABSENCE_MS = 15 * 60_000;

/**
 * @param enabled Hold the check off until the caller says the launch has settled.
 *
 * Defaults to true so every existing caller is unaffected. `app/_layout.tsx` passes false
 * until `InteractionManager.runAfterInteractions` fires, because the bundle DOWNLOAD competes
 * for bandwidth with the launch's critical path — `/api/auth/me` and then the dashboard
 * queries warmed alongside the reveal. On a mobile connection that download is not a
 * background task; it is the reason the balance takes seconds to appear.
 *
 * Deferring costs nothing, because a fetched bundle is only ever applied at the NEXT cold
 * start (see the long note below on why this hook must never reload).
 */
export interface OtaUpdateState {
  /**
   * A newer bundle is downloaded and sitting on disk, waiting for a restart.
   *
   * ## Why this is returned rather than acted on
   *
   * The hook used to fetch silently and tell nobody, and `expo-updates` applies a fetched bundle
   * only at the next COLD start. So the sequence for a customer was: open the app (downloads),
   * keep using it (nothing changes), background it, come back (still nothing — resuming is not a
   * cold start), and eventually fully kill and reopen it, at which point the update appears.
   *
   * Nothing in the app said any of that was happening. The reported symptom was simply "the
   * subscription have not changed" about a change that had shipped, been published, and was sitting
   * downloaded on the device — which is indistinguishable, from the outside, from the fix not
   * working. It also cost a round trip of investigation on a bug that did not exist.
   *
   * Reloading automatically is NOT the answer and the long note below explains why at length: it
   * tears down `/api/auth/me` mid-flight and reads as being logged out. The answer is to make the
   * pending update VISIBLE and let the customer choose the moment. A restart somebody asked for is
   * a different thing from one imposed on them.
   */
  updateReady: boolean;
  /** Restart into the downloaded bundle. Only ever call this from an explicit customer action. */
  applyUpdate: () => Promise<void>;
}

export function useOtaUpdates({ enabled = true }: { enabled?: boolean } = {}): OtaUpdateState {
  const checking = useRef(false);
  const lastCheck = useRef(0);
  /** When the app last left the foreground. `null` means "we are on the launch path". */
  const leftAt = useRef<number | null>(null);
  const [updateReady, setUpdateReady] = useState(false);
  /*
   * There is deliberately no `isLaunchCheck` ref any more.
   *
   * It existed to allow `reloadAsync()` on the launch check only, after an earlier fix had
   * removed the reload from the foreground path (it was flashing the biometric lock screen
   * mid-session). The launch reload was then removed too, for the reason set out below — so
   * the ref was assigned on every run and read by nothing.
   *
   * Removed rather than left: a live-looking flag that controls nothing invites the next
   * reader to restore behaviour around it, and the behaviour it used to gate is the one thing
   * this hook must not do.
   */

  useEffect(() => {
    if (!enabled) return;
    if (!Updates.isEnabled) return;

    /*
     * Download, never restart.
     *
     * ## Why the launch reload is gone
     *
     * The previous version called `Updates.reloadAsync()` on the launch check, with the
     * comment "the one moment a restart interrupts nothing". That was wrong, and it is the
     * cause of the reported "the app logs me out whenever an update ships".
     *
     * Launch is precisely when something IS in flight. `AuthContext.initAuth` fires
     * `GET /api/auth/me` as the tree mounts, and `reloadAsync` tears the JS context down
     * underneath it. What the customer sees on the other side is one of:
     *
     *   - the aborted request surfacing as a transport failure → the "Can't reach PulsePay"
     *     retry screen, whose secondary action is "Sign in instead";
     *   - `AppLockGate` re-arming on the fresh mount — it fails closed by design — so the
     *     biometric lock appears unprompted;
     *   - the login form, if the torn-down request had already been counted as a rejection.
     *
     * All three read as "it logged me out". An earlier fix had already removed the reload from
     * the FOREGROUND path for the same reason (it was flashing the lock screen mid-session);
     * this removes the last one.
     *
     * ## Why downloading is still worth doing
     *
     * `expo-updates` is configured with `checkAutomatically: "ON_LOAD"` and
     * `fallbackToCacheTimeout: 0`, so it already applies a downloaded bundle at the next cold
     * start without any help from us. Fetching here means the bundle is ALREADY on disk when
     * that start happens, so the update lands on the very next launch instead of the one after
     * it. The cost is that an update is never applied mid-session — which for an app holding
     * somebody's money is the correct trade: a restart the customer did not ask for, in the
     * middle of a transfer, is worse than seeing a new feature one launch later.
     */
    const run = async () => {
      if (checking.current) return;
      const now = Date.now();
      if (now - lastCheck.current < FOREGROUND_CHECK_COOLDOWN_MS) return;
      checking.current = true;
      lastCheck.current = now;
      try {
        const result = await Updates.checkForUpdateAsync();
        if (result.isAvailable) {
          /*
           * Downloaded, then ANNOUNCED. `expo-updates` will run it at the next cold start on its
           * own; `updateReady` is what lets the UI offer to bring that forward.
           *
           * `isNew` guards the flag rather than the fetch: a bundle already downloaded on a previous
           * run returns `isNew: false`, and flipping the flag for it would offer a restart that
           * changes nothing the customer can see.
           */
          const fetched = await Updates.fetchUpdateAsync();
          if (fetched.isNew) {
            setUpdateReady(true);
            // And tell the Home tab, which is not a descendant of the layout this runs in.
            notifyUpdateReady();
          }
        }
      } catch {
        // Offline, mid-deploy, or the server briefly unreachable. The built-in
        // ON_LOAD check still applies the update on a later launch — this is only
        // an accelerant, never a dependency.
      } finally {
        checking.current = false;
      }
    };

    /**
     * ── APPLYING A DOWNLOADED UPDATE WITHOUT WAITING FOR A COLD START ──────────
     *
     * This is the fix for the reported "All the fixes you have made none have reached the phone",
     * and the diagnosis is worth writing down because the previous reasoning was correct and the
     * conclusion was still wrong.
     *
     * `expo-updates` applies a fetched bundle only at the next COLD start. Backgrounding and
     * resuming is not one; neither is pressing back or home. On Android a customer who never
     * swipe-kills the app from recents may not cold-start it for days — so an update reached them
     * only when the OS happened to reap the process for memory. Measured against a real device:
     * two published updates an hour apart, and the phone was running the FIRST one three hours
     * later, having been used throughout.
     *
     * That makes every over-the-air fix effectively undeliverable, which is a worse failure than
     * the one the no-reload rule was protecting against. And the `UpdateReadyNotice` prompt cannot
     * rescue it, because the prompt ships INSIDE the update it is meant to announce.
     *
     * ## Why this is safe where the launch reload was not
     *
     * The old bug was `reloadAsync()` at LAUNCH: `AuthContext.initAuth` has `GET /api/auth/me` in
     * flight as the tree mounts, and tearing the JS context down under it surfaced as the
     * "Can't reach PulsePay" screen, an unprompted biometric lock, or the login form — all of which
     * read as being logged out. A later fix removed it from the foreground path too, because it was
     * flashing the lock screen mid-session.
     *
     * Both objections are about interrupting something. So the condition here is not a timer but
     * a question with a precise answer: **is the app-lock screen about to appear anyway?**
     *
     *   • If yes, a restart costs the customer nothing they were not already getting. They are
     *     about to be asked for biometrics or a PIN regardless; doing it on a fresh bundle is
     *     indistinguishable from doing it on the old one.
     *   • If no, we do not reload. `UpdateReadyNotice` offers it instead, and the customer chooses.
     *
     * That is why it reuses `shouldLockAfterBackground` — the very predicate `AppLockGate` uses —
     * rather than inventing a threshold. If the two ever disagreed, this would reload while the
     * session stayed open, which is the regression.
     *
     * `leftAt.current === null` is required, so this can never fire on a launch: with no recorded
     * absence there is nothing to reason about, and `shouldLockAfterBackground` deliberately
     * answers TRUE for a null timestamp (a banking app starts locked) — exactly the value that
     * would have reintroduced the launch reload.
     */
    const onForeground = async () => {
      const away = leftAt.current;
      leftAt.current = null;

      // Always check for a newer bundle; that half is unconditional and unchanged.
      void run();

      if (away === null) return;
      if (!isUpdateReady()) return;

      try {
        const mode = await readLockMode();
        const lockIsDue = shouldLockAfterBackground({ mode, backgroundedAt: away, now: Date.now() });
        /*
         * The fallback is scoped to `mode: 'never'`, and that scoping is load-bearing.
         *
         * It was first written as an unscoped `|| absence >= LONG_ABSENCE_MS`, and a test of the
         * composition caught what that does to a customer on the `30min` lock: away for 20 minutes,
         * their lock is NOT due — the session is legitimately still open — but the 15-minute fallback
         * fires and restarts the app anyway. That is the mid-session reload this whole condition
         * exists to avoid, reintroduced by the escape hatch meant to help a different group.
         *
         * Raising the constant above 30 minutes would also work and would be fragile: it would have
         * to be re-checked every time a lock option is added. Naming the one mode the fallback is FOR
         * cannot drift.
         */
        const lockIsOff = mode === 'never';
        if (!lockIsDue && !(lockIsOff && Date.now() - away >= LONG_ABSENCE_MS)) return;
        await applyPendingUpdate();
      } catch {
        /*
         * Reading the lock mode failed. Do nothing — the notice and the next cold start both still
         * apply the update, and guessing here could reload mid-session.
         */
      }
    };

    void run();

    const sub = AppState.addEventListener('change', (state: AppStateStatus) => {
      if (state !== 'active') {
        /*
         * Our OWN record of when the app left, deliberately not `appLock`'s persisted
         * `backgroundedAt`. `AppLockGate` clears that key once it has decided whether to lock, so
         * reading it here would be a race with a component that has every right to consume it.
         */
        leftAt.current = Date.now();
        return;
      }
      void onForeground();
    });
    return () => sub.remove();
    // `enabled` flips once, from false to true, when the launch has settled.
  }, [enabled]);

  return { updateReady, applyUpdate: applyPendingUpdate };
}

/**
 * Restart into the downloaded bundle. The ONLY place `reloadAsync` is called, and only ever from an
 * explicit customer action.
 *
 * Everything the long note above says about automatic reloads still holds — it is exactly why this is
 * not called on launch or on foreground. What makes it safe here is consent and timing: the customer
 * has tapped a prompt that says the app will restart, so a fresh `AppLockGate` or a re-run `initAuth`
 * is an expected consequence rather than an unexplained logout.
 *
 * A standalone function rather than a hook member so `UpdateReadyNotice` can call it without
 * mounting a second `useOtaUpdates` — two instances would each run their own check-and-fetch.
 */
export async function applyPendingUpdate(): Promise<void> {
  try {
    await Updates.reloadAsync();
  } catch {
    /*
     * Nothing to do and nothing to say. A failed reload leaves the app exactly as it was, with the
     * bundle still on disk, and `expo-updates` will apply it at the next cold start regardless — so
     * the customer loses the immediacy, not the update.
     */
  }
}
