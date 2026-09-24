import { useColorScheme } from 'react-native';
import colors from '@/constants/colors';

type ColorScheme = typeof colors.light & { radius: number };

export function useSystemColors(): ColorScheme {
  const scheme = useColorScheme();
  const palette = scheme === 'dark' ? colors.dark : colors.light;
  return { ...palette, radius: colors.radius };
}
