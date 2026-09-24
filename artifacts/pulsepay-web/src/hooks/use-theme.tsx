import { createContext, useContext, useEffect, useState } from "react";
import { prefersDarkScheme, readLocal, writeLocal } from "@/lib/safeStorage";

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

export function ThemeProvider({
  children,
  defaultTheme = "light",
  storageKey,
  ...props
}: ThemeProviderProps & { storageKey: string }) {
  const [theme, setTheme] = useState<Theme>(() => {
    const stored = readLocal(storageKey) as Theme | null;
    if (stored !== "dark" && stored !== "light" && stored !== "system") {
      writeLocal(storageKey, defaultTheme);
      return defaultTheme;
    }
    return stored;
  });

  useEffect(() => {
    if (theme !== "system") return;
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
