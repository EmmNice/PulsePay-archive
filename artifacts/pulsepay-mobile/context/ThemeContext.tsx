import React, { createContext, useContext, useEffect, useState } from 'react';
import { useColorScheme as useSystemColorScheme } from 'react-native';
import { preferenceStore } from '@/lib/secureStorage';

export type ThemePreference = 'light' | 'dark' | 'violet' | 'graphite' | 'system';

/** Which colour set the app is painted in. */
export type ThemePalette = 'light' | 'dark' | 'violet' | 'graphite';

const THEME_PREFERENCE_KEY = 'pulsepay_theme_preference';

interface ThemeContextValue {
  preference: ThemePreference;
  /** Light or dark, for things that only know two modes: the status bar, blur tint, keyboards. */
  effective: 'light' | 'dark';
  palette: ThemePalette;
  setPreference: (pref: ThemePreference) => void;
  loading: boolean;
}

const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);

function isThemePreference(v: unknown): v is ThemePreference {
  return v === 'light' || v === 'dark' || v === 'violet' || v === 'graphite' || v === 'system';
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const systemScheme = useSystemColorScheme();
  const [preference, setPreferenceState] = useState<ThemePreference>('system');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    void preferenceStore.get(THEME_PREFERENCE_KEY).then((stored) => {
      if (cancelled) return;
      if (isThemePreference(stored)) setPreferenceState(stored);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const setPreference = (pref: ThemePreference) => {
    setPreferenceState(pref);
    void preferenceStore.set(THEME_PREFERENCE_KEY, pref);
  };

  const palette: ThemePalette =
    preference === 'system' ? (systemScheme === 'dark' ? 'dark' : 'light') : preference;
  const effective: 'light' | 'dark' = palette === 'light' ? 'light' : 'dark';

  return (
    <ThemeContext.Provider value={{ preference, effective, palette, setPreference, loading }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useThemePreference(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useThemePreference must be used within a ThemeProvider');
  return ctx;
}
