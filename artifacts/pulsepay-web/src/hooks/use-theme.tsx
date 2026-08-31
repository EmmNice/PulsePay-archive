import { createContext, useContext, useEffect, useState } from "react";
import { prefersDarkScheme, readLocal, writeLocal } from "@/lib/safeStorage";

/**
 * Public marketing/auth routes have no dark-mode styling of their own — see
 * the identical list (and the full explanation) in public/theme-init.js and
 * App.tsx's useEnforceLightOnPublicRoutes(). Duplicated here because
 * ThemeProvider mounts once, above the router, and its own effect was found
 * to win a mount-order race against that route-level enforcement: React
 * commits a child's effects before its parent's, so on the very first paint
 * of a light-only route (a full page load, not a client-side navigation)
 * ThemeProvider's effect ran AFTER useEnforceLightOnPublicRoutes and silently
 * reapplied "dark" over the correct "light" class. Client-side navigation
 * away from the app didn't show this, because ThemeProvider's effect only
 * re-runs when `theme` state changes, not on every route change — so the bug
 * only reproduced on a hard reload/fresh visit to a light-only URL while a
 * dark preference was saved, which matches the reported symptom exactly.
 */
const LIGHT_ONLY_PATHS = new Set([
  "/", "/login", "/signup", "/forgot-password", "/reset-password",
  "/privacy", "/terms", "/features", "/how-it-works", "/security",
  "/faq", "/contact", "/demo",
]);

function isLightOnlyPath(pathname: string): boolean {
  if (pathname === "/admin" || pathname === "/admin-login" || pathname.startsWith("/admin/")) {
    return false;
  }
  return LIGHT_ONLY_PATHS.has(pathname);
}

type Theme = "dark" | "light" | "system";

type ThemeProviderProps = {
  children: React.ReactNode;
  defaultTheme?: Theme;
  storageKey?: string;
};

type ThemeProviderState = {
  theme: Theme;
  setTheme: (theme: Theme) => void;
};

const initialState: ThemeProviderState = {
  theme: "light",
  setTheme: () => null,
};

const ThemeProviderContext = createContext<ThemeProviderState>(initialState);

/**
 * `storageKey` is required rather than defaulted.
 *
 * It used to default to the customer app's key, `"pulsepay-ui-theme"`. Now that the
 * customer app and the admin console are separate builds sharing this hook, a default
 * means the two products can silently end up writing each other's stored preference,
 * and it puts the customer key's string literal into the admin bundle. Each
 * application naming its own key is one word of typing and removes both problems.
 */
export function ThemeProvider({
  children,
  defaultTheme = "light",
  storageKey,
  ...props
}: ThemeProviderProps & { storageKey: string }) {
  const [theme, setTheme] = useState<Theme>(() => {
    /*
     * Read through safeStorage, because this runs during render.
     *
     * `localStorage` here was a bare, unguarded access inside a `useState` initialiser —
     * and `ThemeProvider` wraps the entire application, public pages and sign-in included.
     * Web Storage throws rather than returning null whenever a browser has decided the
     * page may not have it: Safari private windows, Safari with Lockdown Mode, any
     * "block all site data" setting, and embedded webviews with DOM storage off all raise
     * `SecurityError` on the property access itself.
     *
     * That made a stored colour preference a hard dependency of the app booting. For an
     * affected customer, every route — including the login form — threw during render.
     * Nothing about a theme justifies that, so an unavailable store now simply means
     * "no saved choice".
     */
    const stored = readLocal(storageKey) as Theme | null;
    // PulsePay Mist (light) is the default appearance, so a customer who has
    // never chosen gets light. "system" is a legitimate saved choice and must be
    // preserved — an earlier version coerced it to the default, which silently
    // removed the System option for anyone who had picked it.
    if (stored !== "dark" && stored !== "light" && stored !== "system") {
      // Best-effort: if the write is refused the app still renders, it just re-derives
      // the default on the next load.
      writeLocal(storageKey, defaultTheme);
      return defaultTheme;
    }
    return stored;
  });

  // Follow the OS while "system" is selected, rather than only reading it once
  // on mount: otherwise the app stops matching the phone at sunset.
  useEffect(() => {
    if (theme !== "system") return;
    /*
     * Guarded like every other `matchMedia` call: it is absent in some embedded webviews, and
     * an unguarded call here throws inside an effect on the provider that wraps the whole
     * app. The consequence of it being missing is only that the theme stops following the OS
     * at sunset, which is not worth a crash.
     */
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      if (isLightOnlyPath(window.location.pathname)) return;
      const root = window.document.documentElement;
      root.classList.remove("light", "dark");
      root.classList.add(media.matches ? "dark" : "light");
    };
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [theme]);

  useEffect(() => {
    // Cede control on light-only routes. Two other mechanisms already handle
    // the DOM class there, and both run strictly before this effect:
    //   - theme-init.js sets it pre-paint, before React even mounts.
    //   - Layout.tsx (which wraps <Dashboard/>, the authenticated render of
    //     the dual-purpose "/" route) uses useLayoutEffect, which React always
    //     flushes before any useEffect in the same commit.
    // ThemeProvider is an ANCESTOR of the router, so — for effects of the same
    // type — its useEffect commits AFTER any descendant's (e.g.
    // useEnforceLightOnPublicRoutes in App.tsx), not before. Unconditionally
    // writing the saved theme here on mount was overwriting the correct
    // "light" class that the descendant had already applied a moment earlier,
    // which only surfaced on a hard reload of a light-only route (client-side
    // navigation never re-runs this effect, since it doesn't depend on path).
    if (isLightOnlyPath(window.location.pathname)) return;

    const root = window.document.documentElement;
    root.classList.remove("light", "dark");
    if (theme === "system") {
      const systemTheme = prefersDarkScheme() ? "dark" : "light";
      root.classList.add(systemTheme);
      return;
    }
    root.classList.add(theme);
  }, [theme]);

  const value = {
    theme,
    setTheme: (theme: Theme) => {
      /*
       * The write is best-effort but `setTheme` is not: the choice must take effect for
       * this session even where it cannot be persisted, so the state update happens
       * regardless. Previously a refused write threw out of the click handler and the
       * theme silently did not change.
       */
      writeLocal(storageKey, theme);
      setTheme(theme);
    },
  };

  return (
    <ThemeProviderContext.Provider {...props} value={value}>
      {children}
    </ThemeProviderContext.Provider>
  );
}

export const useTheme = () => {
  const context = useContext(ThemeProviderContext);
  if (context === undefined)
    throw new Error("useTheme must be used within a ThemeProvider");
  return context;
};
