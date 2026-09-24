import { Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  computeScreenLayout,
  type LayoutPlatform,
  type ScreenLayout,
} from '@/lib/layout';

export function useScreenLayout(): ScreenLayout {
  const insets = useSafeAreaInsets();
  return computeScreenLayout(Platform.OS as LayoutPlatform, insets);
}
