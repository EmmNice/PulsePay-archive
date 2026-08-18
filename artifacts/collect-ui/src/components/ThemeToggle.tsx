/**
 * Theme toggle, and the hook that owns the preference.
 *
 * The decision logic lives in `lib/theme.ts` and is tested there; this is the React binding
 * and the DOM write. Reading `localStorage` is wrapped because it throws in a Safari private
 * window — a theme preference must never be able to break the app that hosts it.
 */
import { useCallback, useEffect, useState } from "react";
import { Monitor, Moon, Sun } from "lucide-react";
import {
  type ThemePreference,
  THEME_STORAGE_KEY,
  isThemePreference,
  nextTheme,
  themeAttribute,
  themeLabel,
} from "../lib/theme.js";
import { Button } from "./Button.js";

function readStored(): ThemePreference {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    return isThemePreference(raw) ? raw : "system";
  } catch {
    // Private browsing, disabled storage. Defaulting is correct; throwing is not.
    return "system";
  }
}

function applyTheme(preference: ThemePreference): void {
  const attribute = themeAttribute(preference);
  const root = document.documentElement;
  // ABSENT for "system", so the tokens' prefers-color-scheme block applies. See theme.ts.
  if (attribute === null) root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", attribute);
}

export function useTheme(): {
  readonly preference: ThemePreference;
  readonly setPreference: (next: ThemePreference) => void;
  readonly cycle: () => void;
} {
  const [preference, setPreferenceState] = useState<ThemePreference>(() =>
    typeof window === "undefined" ? "system" : readStored(),
  );

  useEffect(() => {
    applyTheme(preference);
  }, [preference]);

  const setPreference = useCallback((next: ThemePreference) => {
    setPreferenceState(next);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Preference simply will not persist. The session still honours it.
    }
  }, []);

  const cycle = useCallback(() => {
    setPreferenceState((current) => {
      const next = nextTheme(current);
      try {
        localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        /* not persisted */
      }
      return next;
    });
  }, []);

  return { preference, setPreference, cycle };
}

export function ThemeToggle() {
  const { preference, cycle } = useTheme();
  const Icon = preference === "light" ? Sun : preference === "dark" ? Moon : Monitor;

  return (
    <Button
      iconOnly
      variant="ghost"
      size="sm"
      onClick={cycle}
      // The label states the CURRENT theme and what the control does, because an icon alone
      // cannot say "currently following your system setting".
      aria-label={`Theme: ${themeLabel(preference)}. Activate to change.`}
      title={`Theme: ${themeLabel(preference)}`}
      leadingIcon={<Icon size={16} />}
    />
  );
}
