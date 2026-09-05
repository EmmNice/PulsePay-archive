import { useEffect, useRef } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import * as Updates from 'expo-updates';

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
export function useOtaUpdates({ enabled = true }: { enabled?: boolean } = {}): void {
  const checking = useRef(false);
  const lastCheck = useRef(0);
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
          // Downloaded and left for `expo-updates` to run at the next launch.
          await Updates.fetchUpdateAsync();
        }
      } catch {
        // Offline, mid-deploy, or the server briefly unreachable. The built-in
        // ON_LOAD check still applies the update on a later launch — this is only
        // an accelerant, never a dependency.
      } finally {
        checking.current = false;
      }
    };

    void run();

    const sub = AppState.addEventListener('change', (state: AppStateStatus) => {
      if (state === 'active') void run();
    });
    return () => sub.remove();
    // `enabled` flips once, from false to true, when the launch has settled.
  }, [enabled]);
}
