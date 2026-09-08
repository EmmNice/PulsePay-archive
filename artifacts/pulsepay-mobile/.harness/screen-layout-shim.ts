/**
 * `useScreenLayout`, pinned to a NATIVE platform for the harness.
 *
 * ## Why this shim is necessary, and what it caught
 *
 * `computeScreenLayout` branches on the platform, and the `web` branch is a different set of numbers:
 * `tabBarClearance` is `WEB_BOTTOM_PAD` (34) there, against `56 + insets.bottom + 16` (106) on Android.
 * Under react-native-web `Platform.OS` is `'web'`, so every component that reads this hook was laying
 * itself out with web spacing.
 *
 * That made the harness silently useless for the thing it was being used to check. The first
 * measurement of the card-gate PIN sheet reported the 0 key sitting 56px BEHIND the tab bar — with the
 * fix already applied — because the panel had reserved 34px instead of 106px. Both the broken and the
 * fixed code measure identically on the web branch, so without this shim the harness would have
 * confirmed a bug that was already fixed, or passed one that was not.
 *
 * Android rather than iOS because it is the platform in the report, and because its 56dp tab row is
 * the taller of the two — so a panel that clears the bar here clears it on iOS as well.
 *
 * The inset pair matches `SafeAreaProvider`'s `initialMetrics` in `Harness.tsx`. They have to agree:
 * the provider positions the frame and this decides how much room the content reserves inside it, and
 * a mismatch would measure a device that does not exist.
 */
import { computeScreenLayout, type ScreenLayout } from '../lib/layout';

/** Matches `INSETS` in Harness.tsx — a gesture-nav Android phone. */
const HARNESS_INSETS = { top: 47, bottom: 34 };

export function useScreenLayout(): ScreenLayout {
  return computeScreenLayout('android', HARNESS_INSETS);
}
