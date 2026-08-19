import colors from '@/constants/colors';
import { useThemePreference } from '@/context/ThemeContext';

type ColorScheme = typeof colors.light & { radius: number };

/**
 * Resolves the palette from the customer's OWN appearance choice
 * (`ThemeContext` — Light / Dark / System), not directly from the OS.
 *
 * This used to call React Native's `useColorScheme()` straight through, which
 * meant "System" was the only possible behaviour — there was no way to force
 * Light or Dark regardless of the phone's own setting, and no preference was
 * ever persisted. `ThemeContext` already resolves "system" against the live
 * OS scheme, so this hook now just reads its `effective` value.
 */
export function useColors(): ColorScheme {
  const { effective } = useThemePreference();
  const palette = effective === 'dark' ? colors.dark : colors.light;
  return { ...palette, radius: colors.radius };
}
