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

export function useOtaUpdates(): void {
  const checking = useRef(false);
  const lastCheck = useRef(0);
  /**
   * Whether this is still the launch check.
   *
   * ── THE BUG THIS FIXES ───────────────────────────────────────────────────────
   *
   * This hook used to `reloadAsync()` from the FOREGROUND handler as well. Reloading
   * restarts the JS bundle, which remounts the whole tree — including `AppLockGate`,
   * which fails closed and therefore locks. So any time a customer switched away and
   * came back while an update happened to be published, the app restarted under them
   * and threw up the biometric lock screen for no reason they could see.
   *
   * That is the reported "sometimes my app just flashes back to the biometric login
   * screen", and "sometimes" was exactly right: it only happened when a new bundle was
   * waiting. It was self-inflicted by this hook.
   *
   * A reload is only ever acceptable when nothing is in progress, and the only moment
   * that is guaranteed is the launch check — before the customer has done anything. On
   * a foreground return the update is still FETCHED, so it is already on disk and
   * applies on the next natural launch; it just never yanks the app out from under
   * somebody who is mid-transfer.
   */
  const isLaunchCheck = useRef(true);

  useEffect(() => {
    if (!Updates.isEnabled) return;

    const run = async (allowReload: boolean) => {
      if (checking.current) return;
      const now = Date.now();
      if (now - lastCheck.current < FOREGROUND_CHECK_COOLDOWN_MS) return;
      checking.current = true;
      lastCheck.current = now;
      try {
        const result = await Updates.checkForUpdateAsync();
        if (result.isAvailable) {
          await Updates.fetchUpdateAsync();
          /*
           * Restart ONLY at launch. On the other side of this the next check finds
           * nothing new, so it cannot loop. On a foreground return we stop here: the
           * bundle is downloaded and `expo-updates` runs it at the next launch.
           */
          if (allowReload) await Updates.reloadAsync();
        }
      } catch {
        // Offline, mid-deploy, or the server briefly unreachable. The built-in
        // ON_LOAD check still applies the update on a later launch — this is only
        // an accelerant, never a dependency.
      } finally {
        checking.current = false;
      }
    };

    // On launch — the one moment a restart interrupts nothing.
    void run(true);
    isLaunchCheck.current = false;

    // On every foreground return: download only, never restart. See `isLaunchCheck`.
    const sub = AppState.addEventListener('change', (state: AppStateStatus) => {
      if (state === 'active') void run(false);
    });
    return () => sub.remove();
  }, []);
}
