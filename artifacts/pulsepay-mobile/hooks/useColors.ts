import colors from '@/constants/colors';
import { useThemePreference } from '@/context/ThemeContext';

type ColorScheme = typeof colors.light & { radius: number };

export function useColors(): ColorScheme {
  const { palette } = useThemePreference();
  return { ...colors[palette ?? 'light'], radius: colors.radius };
}
