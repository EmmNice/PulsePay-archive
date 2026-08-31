/**
 * src/lib/safeStorage.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Web Storage access that cannot take the application down with it.
 *
 * ## Why a wrapper for a one-line API
 *
 * `localStorage.getItem` is widely treated as infallible. It is not — it *throws*, not
 * returns null, in several ordinary situations:
 *
 *   - Safari with "Prevent cross-site tracking" or Lockdown Mode, and every browser's
 *     private window, can refuse storage to a page entirely, raising `SecurityError` on
 *     the first property access.
 *   - Storage that is full raises `QuotaExceededError` on write.
 *   - Any embedded/webview context where the host has disabled DOM storage.
 *
 * That matters here more than it would in most apps, because the customer app read
 * `localStorage` inside a `useState` initialiser in `Layout` — the component that wraps
 * *every* signed-in screen. A throw there is not a degraded theme; it is a throw during
 * render of the shell, which means the error boundary and a grey screen on every route,
 * for every affected customer, with no way to click past it.
 *
 * A stored display preference is worth exactly nothing compared to the app rendering, so
 * every function here degrades to "no value" and continues.
 */

/**
 * Read a key, or null if storage is unavailable for any reason.
 *
 * The `catch` covers both a throwing `getItem` and a throwing *access* to the
 * `localStorage` property itself, which is the form Safari's refusal actually takes.
 */
export function readLocal(key: string): string | null {
  try {
    /*
     * Reached through `globalThis`, not `window`.
     *
     * Identical in a browser — `window` *is* `globalThis` there — and it means these helpers
     * also work anywhere `window` is not defined, which includes this project's own test
     * environment (`environment: "node"` with a Storage stub on `globalThis`). Binding to
     * `window` would make every function here return the failure value under test, so the
     * fallbacks would be the only behaviour ever exercised and the real path would be
     * untested.
     */
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

/** Write a key. Returns whether it stuck, for callers that care; most should not. */
export function writeLocal(key: string, value: string): boolean {
  try {
    const store = globalThis.localStorage;
    if (!store) return false;
    store.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/** Read from session storage, or null if unavailable. */
export function readSession(key: string): string | null {
  try {
    return globalThis.sessionStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

/** Write to session storage. Returns whether it stuck. */
export function writeSession(key: string, value: string): boolean {
  try {
    const store = globalThis.sessionStorage;
    if (!store) return false;
    store.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Does this browser prefer a dark colour scheme?
 *
 * Wrapped for the same reason as storage: `window.matchMedia` is absent in some embedded
 * webviews and in any non-browser environment that renders this code, and it was being
 * called unguarded in the same render-time code path as the theme read. Light is the
 * safer default when we cannot tell — it is the scheme that stays legible if a stylesheet
 * has not applied yet.
 */
export function prefersDarkScheme(): boolean {
  try {
    if (typeof globalThis.matchMedia !== "function") return false;
    return globalThis.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return false;
  }
}
