import { createContext, useContext, useEffect } from "react";

type ThemeProviderState = {
  theme: "light";
  setTheme: (theme: string) => void;
};

const ThemeProviderContext = createContext<ThemeProviderState>({
  theme: "light",
  setTheme: () => null,
});

export function ThemeProvider({ children, ...props }: { children: React.ReactNode; [key: string]: any }) {
  useEffect(() => {
    const root = window.document.documentElement;
    root.classList.remove("dark");
    root.classList.add("light");
    localStorage.removeItem("pulsepay-ui-theme");
  }, []);

  return (
    <ThemeProviderContext.Provider {...props} value={{ theme: "light", setTheme: () => null }}>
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
