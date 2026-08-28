/**
 * App-lock policy: the options, the storage keys, and the elapsed-time rule.
 *
 * WHY THIS FILE EXISTS
 *
 * The lock mode was defined in AppLockScreen.tsx as `LOCK_MODE_STORAGE_KEY`, and
 * then re-read in App.tsx as a bare string literal `"pulsepay_lock_mode"` with a
 * second, independent mapping from mode to milliseconds. Two copies of the same
 * decision: the screen decided what to offer, the gate decided what to honour,
 * and nothing made them agree. An option added to one list simply did not work.
 * (The same class of bug is recorded in the AppLockScreen header, where Settings
 * and Security centre each had a summary map with different defaults, so the row
 * could read "Locks after 5 mins" while the screen showed "Immediately".)
 *
 * Everything about the policy is therefore here, and both consumers import it.
 *
 * WHAT IS AND IS NOT A SECURITY BOUNDARY
 *
 * The lock is a client-side privacy gate over an already-authenticated session.
 * It stops someone picking up an unattended phone from reading the account; it is
 * not an authorisation control, because the session cookie remains valid while
 * locked and the API is reachable regardless. Clearing the flag in devtools
 * unlocks the UI. That is an accepted limit of a web app, and the reason UNLOCK is
 * verified server-side (POST /api/auth/verify-password) rather than by a local
 * boolean: storage can impose the lock, never satisfy it.
 *
 * Native Android/iOS will replace the storage flag with a keychain/Keystore-backed
 * credential and biometric prompt. The elapsed-time rule below is deliberately
 * expressed independently of how the app is backgrounded so those clients can
 * reuse it verbatim.
 */

export const LOCK_MODE_STORAGE_KEY = "pulsepay_lock_mode";

/** Set to `"true"` while the app is locked. Per-tab, so it dies with the tab. */
export const LOCKED_STORAGE_KEY = "pulsepay_app_locked";

/**
 * Wall-clock time the app was last backgrounded.
 *
 * Deliberately localStorage, not sessionStorage, and not a React ref.
 *
 * This was a `useRef` in App.tsx, which made the timed modes trivially
 * defeatable: the ref died with the page, so backgrounding the app, closing the
 * tab, and returning an hour later left nothing to compare against and the app
 * opened unlocked. A customer selecting "After 30 minutes" was protected only for
 * as long as the page happened to stay loaded — that is, only in the case where
 * they had not really left.
 *
 * Persisting the timestamp beyond the tab is what makes "measure real elapsed
 * background time" true rather than aspirational.
 */
export const HIDDEN_AT_STORAGE_KEY = "pulsepay_lock_hidden_at";

/** Fired when the preference changes, so a mounted gate can re-read it. */
export const LOCK_MODE_CHANGED_EVENT = "pulsepay:lock-mode-changed";

export type LockMode = "immediately" | "1min" | "5min" | "15min" | "30min" | "never";

export const LOCK_OPTIONS: {
  value: LockMode;
  label: string;
  desc: string;
  summary: string;
}[] = [
  { value: "immediately", label: "Immediately",      desc: "Lock as soon as you leave the app",  summary: "Locks immediately" },
  { value: "1min",        label: "After 1 minute",   desc: "Lock after 1 min away",              summary: "Locks after 1 min" },
  { value: "5min",        label: "After 5 minutes",  desc: "Lock after 5 mins away",             summary: "Locks after 5 mins" },
  { value: "15min",       label: "After 15 minutes", desc: "Lock after 15 mins away",            summary: "Locks after 15 mins" },
  { value: "30min",       label: "After 30 minutes", desc: "Lock after 30 mins away",            summary: "Locks after 30 mins" },
  { value: "never",       label: "Never",            desc: "Stay unlocked — not recommended",    summary: "Never locks" },
];

/** Most secure option wins when nothing is stored or the value is unreadable. */
export const DEFAULT_LOCK_MODE: LockMode = "immediately";

/**
 * Modes that no longer appear in LOCK_OPTIONS, mapped to their nearest survivor.
 *
 * "10min" shipped previously. Dropping it without a mapping would silently reset
 * those customers to the default — a *stricter* setting, so not a safety problem,
 * but a change to a security preference they chose, made without telling them.
 * 15 minutes is the closest remaining option.
 */
const LEGACY_MODES: Record<string, LockMode> = { "10min": "15min" };

export function readLockMode(): LockMode {
  try {
    const stored = localStorage.getItem(LOCK_MODE_STORAGE_KEY);
    if (!stored) return DEFAULT_LOCK_MODE;
    if (LOCK_OPTIONS.some((o) => o.value === stored)) return stored as LockMode;
    const migrated = LEGACY_MODES[stored];
    if (migrated) {
      localStorage.setItem(LOCK_MODE_STORAGE_KEY, migrated);
      return migrated;
    }
    return DEFAULT_LOCK_MODE;
  } catch {
    return DEFAULT_LOCK_MODE;
  }
}

export function writeLockMode(mode: LockMode): void {
  try {
    localStorage.setItem(LOCK_MODE_STORAGE_KEY, mode);
  } catch {
    /* storage unavailable — the in-memory selection still applies this session */
  }
  // The gate reads the mode when its effect runs. Without this the effect's
  // dependencies never change, so a customer switching from "Never" to
  // "Immediately" stayed on the old policy until the next route change or
  // reload — the setting appeared to save while doing nothing.
  try {
    window.dispatchEvent(new Event(LOCK_MODE_CHANGED_EVENT));
  } catch {
    /* non-browser environment */
  }
}

/** Summary line for the Security centre row. Single source of truth. */
export function lockModeSummary(): string {
  const mode = readLockMode();
  return LOCK_OPTIONS.find((o) => o.value === mode)?.summary ?? "Locks immediately";
}

/**
 * Milliseconds of background time before locking.
 * `0` = lock the moment the app is backgrounded. `null` = never lock.
 */
export function lockAfterMs(mode: LockMode = readLockMode()): number | null {
  switch (mode) {
    case "immediately": return 0;
    case "1min":        return 60_000;
    case "5min":        return 5 * 60_000;
    case "15min":       return 15 * 60_000;
    case "30min":       return 30 * 60_000;
    case "never":       return null;
    default:            return 0;
  }
}

// ── Persisted background timestamp ───────────────────────────────────────────

export function markBackgrounded(at: number = Date.now()): void {
  try { localStorage.setItem(HIDDEN_AT_STORAGE_KEY, String(at)); } catch { /* ignore */ }
}

export function readBackgroundedAt(): number | null {
  try {
    const raw = localStorage.getItem(HIDDEN_AT_STORAGE_KEY);
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export function clearBackgrounded(): void {
  try { localStorage.removeItem(HIDDEN_AT_STORAGE_KEY); } catch { /* ignore */ }
}

// ── Lock flag ────────────────────────────────────────────────────────────────

export function readPersistedLock(): boolean {
  try { return sessionStorage.getItem(LOCKED_STORAGE_KEY) === "true"; } catch { return false; }
}

export function writePersistedLock(locked: boolean): void {
  try {
    if (locked) sessionStorage.setItem(LOCKED_STORAGE_KEY, "true");
    else sessionStorage.removeItem(LOCKED_STORAGE_KEY);
  } catch {
    /* storage unavailable — fall back to in-memory only */
  }
}

/**
 * Should the app be locked right now, given how long it has been backgrounded?
 *
 * Pure, and separated from the event plumbing on purpose: this is the rule worth
 * testing and worth reusing on native, where "backgrounded" arrives through a
 * completely different lifecycle callback.
 */
export function shouldLockAfterBackground(args: {
  mode: LockMode;
  backgroundedAt: number | null;
  now: number;
}): boolean {
  const ms = lockAfterMs(args.mode);
  if (ms === null) return false;              // "never"
  if (args.backgroundedAt === null) return false;
  return args.now - args.backgroundedAt >= ms;
}
