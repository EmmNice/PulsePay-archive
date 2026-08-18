import { describe, expect, it } from "vitest";
import {
  type ThemePreference,
  isThemePreference,
  nextTheme,
  resolveTheme,
  themeAttribute,
  themeLabel,
} from "./theme.js";

describe("resolveTheme", () => {
  it("follows the OS when the preference is system", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
  });

  it("overrides the OS when the user has chosen explicitly", () => {
    // Someone who picked light must keep light at night, and vice versa.
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
  });
});

describe("themeAttribute", () => {
  it("returns null for system, so the attribute is ABSENT", () => {
    /*
     * THE SUBTLE BUG THIS GUARDS.
     *
     * The tokens' dark block is `@media (prefers-color-scheme: dark)` gated on
     * `:not([data-theme="light"]):not([data-theme="dark"])`. Writing `data-theme="system"`
     * matches no token block at all, so the app would be stuck light for every user who
     * never touched the toggle — the majority.
     */
    expect(themeAttribute("system")).toBeNull();
  });

  it("returns the explicit choice so the matching token block applies", () => {
    expect(themeAttribute("light")).toBe("light");
    expect(themeAttribute("dark")).toBe("dark");
  });
});

describe("nextTheme", () => {
  it("cycles system → light → dark → system", () => {
    const order: ThemePreference[] = ["system", "light", "dark"];
    expect(nextTheme(order[0]!)).toBe("light");
    expect(nextTheme(order[1]!)).toBe("dark");
    expect(nextTheme(order[2]!)).toBe("system");
  });

  it("returns to the start after three steps, so the toggle is never a dead end", () => {
    let current: ThemePreference = "system";
    for (let i = 0; i < 3; i += 1) current = nextTheme(current);
    expect(current).toBe("system");
  });
});

describe("isThemePreference", () => {
  it("accepts only the three known values", () => {
    expect(isThemePreference("light")).toBe(true);
    expect(isThemePreference("dark")).toBe(true);
    expect(isThemePreference("system")).toBe(true);
  });

  it("rejects anything else, so a corrupted stored value cannot break the theme", () => {
    // localStorage is user-writable; a junk value must fall back rather than propagate.
    for (const value of ["", "SYSTEM", "blue", null, undefined, 1, {}]) {
      expect(isThemePreference(value)).toBe(false);
    }
  });
});

describe("themeLabel", () => {
  it("gives each preference a human label", () => {
    expect(themeLabel("system")).toBe("System");
    expect(themeLabel("light")).toBe("Light");
    expect(themeLabel("dark")).toBe("Dark");
  });
});
