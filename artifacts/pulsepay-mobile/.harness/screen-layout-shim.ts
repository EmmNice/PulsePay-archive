/**
 * `useScreenLayout`, pinned to Android for the harness.
 *
 * Under react-native-web `Platform.OS` is `'web'`, and `computeScreenLayout` then uses web spacing
 * (`tabBarClearance` 34 instead of `56 + insets.bottom + 16`, 106 on Android), so layout checks would
 * measure the wrong numbers. Android's 56dp tab row is the taller, so clearing it here clears iOS too.
 * The insets must match `SafeAreaProvider`'s `initialMetrics` in `Harness.tsx`.
 */
import { computeScreenLayout, type ScreenLayout } from '../lib/layout';

/** Matches `INSETS` in Harness.tsx: a gesture-nav Android phone. */
const HARNESS_INSETS = { top: 47, bottom: 34 };

export function useScreenLayout(): ScreenLayout {
  return computeScreenLayout('android', HARNESS_INSETS);
}
