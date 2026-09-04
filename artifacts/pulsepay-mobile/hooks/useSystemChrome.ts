import { useEffect } from 'react';
import { Platform } from 'react-native';
import * as SystemUI from 'expo-system-ui';

/**
 * Paint the Android system chrome to match the app, so no edge of the window is ever white.
 *
 * ## The bug this fixes
 *
 * A white band appeared between the bottom of the screen content and the Android navigation
 * bar, and the navigation bar itself rendered light grey. Three separate things had to be
 * wrong at once for that, and all three were:
 *
 *   1. **No window background was ever set.** `app.json` had no `expo.backgroundColor` and no
 *      `expo.android.backgroundColor`, so the root Android window used the platform default —
 *      white. Every pixel a screen does not itself paint shows that: the strip below a
 *      ScrollView's content, and the area behind the system bars.
 *
 *   2. **`edgeToEdgeEnabled: true` with no bar configuration.** Edge-to-edge draws the app
 *      *under* the system bars, which is what makes the window background visible there in
 *      the first place. On Android 15+ it is mandatory and cannot be opted out of, so the
 *      only correct response is to configure the bars rather than avoid the mode.
 *
 *   3. **`expo-system-ui` was a dependency but was never called.** It has been in
 *      package.json all along; nothing imported it.
 *
 * ## Why both config AND a runtime call
 *
 * They cover different moments. The `app.json` values are baked into the native theme and so
 * apply from the very first frame — before any JavaScript runs, which is the window that was
 * showing white on launch. The runtime calls here re-assert it after the JS bundle takes
 * over, and are the only way to follow the customer's *chosen* theme, which the static
 * config cannot know.
 *
 * ## Why failures are swallowed
 *
 * This is decoration. `expo-navigation-bar` is a no-op on iOS and its behaviour varies across
 * Android versions — on some, setting the button style throws rather than returning. A theme
 * that cannot be applied must never stop the app from opening, so every call is guarded
 * individually and a failure leaves the previous (config-supplied) colour in place.
 */
export function useSystemChrome(background: string, isDark: boolean): void {
  useEffect(() => {
    let cancelled = false;

    void (async () => {
      // The root window colour, which is the one that was white. Applies on every platform.
      try {
        if (!cancelled) await SystemUI.setBackgroundColorAsync(background);
      } catch {
        // Leave the value from app.json in place.
      }

      /*
       * ── The navigation-bar BUTTON colour is deferred to the next native build ──
       *
       * There was a lazily-`require`d `expo-navigation-bar` call here, guarded by try/catch
       * because the module is not in the v20 binary. The guard was correct and the app still
       * crashed on launch on every OTA — so the reference itself has been removed rather than
       * guarded, because a guard still puts the module in the bundle and the bundle was what
       * was failing. See `lib/nativeBinaryContract.ts`, which records this and is checked by a
       * test.
       *
       * Nothing visible is lost today. The white band on launch — the actual bug — was the
       * window background, and `SystemUI.setBackgroundColorAsync` above fixes it using
       * `expo-system-ui`, which IS in the binary. Under edge-to-edge the nav bar is transparent
       * and only the button tint was ever ours to set.
       *
       * `isDark` is still a parameter, and still used: it is what the button style would key
       * off when this is restored, and removing it would make restoring this a signature change
       * at every call site rather than a few lines here.
       */
      void isDark;
    })();

    return () => {
      cancelled = true;
    };
  }, [background, isDark]);
}
