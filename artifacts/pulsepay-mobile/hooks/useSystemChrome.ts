import { useEffect } from 'react';
import { Platform } from 'react-native';
import * as SystemUI from 'expo-system-ui';
import * as NavigationBar from 'expo-navigation-bar';

export function useSystemChrome(background: string, isDark: boolean): void {
  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        if (!cancelled) await SystemUI.setBackgroundColorAsync(background);
      } catch {
      }

      if (Platform.OS === 'android') {
        try {
          if (!cancelled) await NavigationBar.setBackgroundColorAsync(background);
        } catch {
        }
        try {
          if (!cancelled) await NavigationBar.setButtonStyleAsync(isDark ? 'light' : 'dark');
        } catch {
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [background, isDark]);
}
