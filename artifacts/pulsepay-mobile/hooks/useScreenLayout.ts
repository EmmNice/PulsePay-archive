import { Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  computeScreenLayout,
  type LayoutPlatform,
  type ScreenLayout,
} from '@/lib/layout';

/**
 * Screen edge measurements for the current device.
 *
 * Wires `Platform.OS` and the live safe-area insets into the pure arithmetic in
 * `lib/layout.ts`. Use this rather than reading `useSafeAreaInsets()` and adding a
 * number: the insets are correct on notch, Dynamic Island and home-indicator
 * devices and zero where they do not apply, but only if the fixed part of a
 * measurement is kept as a separate term from the inset.
 */
export function useScreenLayout(): ScreenLayout {
  const insets = useSafeAreaInsets();
  return computeScreenLayout(Platform.OS as LayoutPlatform, insets);
}
