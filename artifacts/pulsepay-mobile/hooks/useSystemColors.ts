import { useColorScheme } from 'react-native';
import colors from '@/constants/colors';

type ColorScheme = typeof colors.light & { radius: number };

/**
 * The palette, WITHOUT needing ThemeProvider.
 *
 * ## Why this exists
 *
 * `useColors()` reads the customer's own Light/Dark/System preference out of
 * `ThemeContext`, and `useThemePreference()` throws when that provider is absent — which
 * is correct: a component that silently rendered the wrong palette would be worse than one
 * that fails loudly.
 *
 * But two components render ABOVE `ThemeProvider` in `app/_layout.tsx`:
 * `DeviceIntegrityGate`, which must run before any storage read so that certificate
 * pinning is installed first, and `ErrorBoundary`, which must sit outside the providers it
 * exists to catch errors in. Both called `useColors()`. Both therefore threw on their first
 * render, above the error boundary, with nothing left to catch it — so the app died at
 * launch on every device with "PulsePay keeps stopping", and the boundary that should have
 * displayed the reason crashed in exactly the same way while trying to.
 *
 * The alternative fix — hoisting `ThemeProvider` to the top — was rejected: it mounts and
 * reads the stored preference immediately, which is precisely the work the integrity gate
 * exists to run before.
 *
 * ## What is given up
 *
 * The OS scheme, not the customer's choice. Somebody who has forced Light on a phone set
 * to Dark will see a dark block screen. That affects two screens which are shown only when
 * the app cannot continue at all, and no stored preference can be read at that point
 * anyway — the gate's whole purpose is to run before that storage is touched.
 */
export function useSystemColors(): ColorScheme {
  const scheme = useColorScheme();
  const palette = scheme === 'dark' ? colors.dark : colors.light;
  return { ...palette, radius: colors.radius };
}
