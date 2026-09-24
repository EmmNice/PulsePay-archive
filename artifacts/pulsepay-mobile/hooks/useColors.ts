import colors from '@/constants/colors';
import { useThemePreference } from '@/context/ThemeContext';

type ColorScheme = typeof colors.light & { radius: number };

export function useColors(): ColorScheme {
  const { effective } = useThemePreference();
  const palette = effective === 'dark' ? colors.dark : colors.light;
  return { ...palette, radius: colors.radius };
}
