/**
 * Theme selection.
 *
 * THREE STATES, NOT TWO: `light`, `dark`, and `system`. "System" is the default and it is a
 * real state, not the absence of a choice — a user who has told their OS they want dark mode
 * should get it without configuring this app, and a user who has explicitly chosen light here
 * must keep it even at night. That is why the DOM attribute is only set for an explicit
 * choice: the tokens' `prefers-color-scheme` block is gated on the attribute being absent.
 *
 * The resolution logic is pure and tested; the DOM write is a separate one-line function, so
 * the decision can be verified without a browser.
 */

export type ThemePreference = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "pulsepay.collect.theme";

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === "light" || value === "dark" || value === "system";
}

/** What a preference actually resolves to, given what the OS reports. */
export function resolveTheme(preference: ThemePreference, systemPrefersDark: boolean): ResolvedTheme {
  if (preference === "system") return systemPrefersDark ? "dark" : "light";
  return preference;
}

/**
 * The value for the root element's `data-theme`.
 *
 * `null` for `system`, deliberately: the attribute must be ABSENT so the tokens'
 * `@media (prefers-color-scheme: dark)` rule — which is gated on
 * `:not([data-theme="light"]):not([data-theme="dark"])` — can take effect. Writing
 * `data-theme="system"` would leave the app permanently light, because no token block matches
 * that value. This is the subtle bug the gating exists to prevent.
 */
export function themeAttribute(preference: ThemePreference): ResolvedTheme | null {
  return preference === "system" ? null : preference;
}

/** The next preference when cycling through the toggle. */
export function nextTheme(current: ThemePreference): ThemePreference {
  if (current === "system") return "light";
  if (current === "light") return "dark";
  return "system";
}

export function themeLabel(preference: ThemePreference): string {
  if (preference === "light") return "Light";
  if (preference === "dark") return "Dark";
  return "System";
}
