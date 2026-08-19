import React, { createContext, useContext, useEffect, useState } from 'react';
import { useColorScheme as useSystemColorScheme } from 'react-native';
import { preferenceStore } from '@/lib/secureStorage';

/**
 * Appearance preference — Light / Dark / System.
 *
 * Mobile had NO version of this at all. `hooks/useColors.ts` called React
 * Native's `useColorScheme()` directly, which only ever reports the OS's live
 * setting — there was no way for a customer to force Light or Dark regardless
 * of the phone's setting, and no persisted choice: a "System" preference is
 * not actually a preference if it's the only thing that's possible.
 *
 * Mirrors web's `hooks/use-theme.tsx` (`Theme = "dark" | "light" | "system"`,
 * persisted, "system" follows the OS live). The storage key lives in
 * `preferenceStore` (plain AsyncStorage) alongside `lockMode` and
 * `biometricPreferred` — disclosure of an appearance choice is harmless, so it
 * belongs with the other non-sensitive preferences, not `secureStore`.
 */
export type ThemePreference = 'light' | 'dark' | 'system';

const THEME_PREFERENCE_KEY = 'pulsepay_theme_preference';

interface ThemeContextValue {
  /** The customer's raw choice — may be "system". */
  preference: ThemePreference;
  /** What to actually render — "system" resolved against the live OS scheme. */
  effective: 'light' | 'dark';
  setPreference: (pref: ThemePreference) => void;
  /** True until the persisted preference has been read once, at launch. */
  loading: boolean;
}

const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);

function isThemePreference(v: unknown): v is ThemePreference {
  return v === 'light' || v === 'dark' || v === 'system';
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

  // "system" follows the OS live — useSystemColorScheme() already re-renders
  // this component when it changes, so no extra listener is needed here (the
  // web equivalent needs one because it's outside React's render tree via
  // window.matchMedia; RN gives this to us as a hook).
  const effective: 'light' | 'dark' =
    preference === 'system' ? (systemScheme === 'dark' ? 'dark' : 'light') : preference;

  return (
    <ThemeContext.Provider value={{ preference, effective, setPreference, loading }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useThemePreference(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useThemePreference must be used within a ThemeProvider');
  return ctx;
}
