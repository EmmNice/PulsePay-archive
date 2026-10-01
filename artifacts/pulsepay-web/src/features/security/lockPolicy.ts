import {
  isLockMode,
  lockDelayFor,
  shouldLockAfterBackground as sharedShouldLockAfterBackground,
  type LockMode as SharedLockMode,
} from "@workspace/app-lock";

export const LOCK_MODE_STORAGE_KEY = "pulsepay_lock_mode";

export const LOCKED_STORAGE_KEY = "pulsepay_app_locked";

export const HIDDEN_AT_STORAGE_KEY = "pulsepay_lock_hidden_at";

export const LOCK_MODE_CHANGED_EVENT = "pulsepay:lock-mode-changed";

/*
 * WHEN to lock is a security rule shared with mobile through @workspace/app-lock. This file keeps only
 * what is web's own: which delays the browser offers, its default, and where it stores them.
 */

/** The delays web offers. A subset of the shared modes — web does not offer "3min". */
export type LockMode = Exclude<SharedLockMode, "3min">;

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

export const DEFAULT_LOCK_MODE: LockMode = "immediately";

const LEGACY_MODES: Record<string, LockMode> = { "10min": "15min" };

export function readLockMode(): LockMode {
  try {
    const stored = localStorage.getItem(LOCK_MODE_STORAGE_KEY);
    if (!stored) return DEFAULT_LOCK_MODE;
    if (isLockMode(stored) && LOCK_OPTIONS.some((o) => o.value === stored)) return stored as LockMode;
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
  }
  try {
    window.dispatchEvent(new Event(LOCK_MODE_CHANGED_EVENT));
  } catch {
  }
}

export function lockModeSummary(): string {
  const mode = readLockMode();
  return LOCK_OPTIONS.find((o) => o.value === mode)?.summary ?? "Locks immediately";
}

export function lockAfterMs(mode: LockMode = readLockMode()): number | null {
  return lockDelayFor(mode);
}

export function markBackgrounded(at: number = Date.now()): void {
  try { localStorage.setItem(HIDDEN_AT_STORAGE_KEY, String(at)); } catch { }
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
  try { localStorage.removeItem(HIDDEN_AT_STORAGE_KEY); } catch { }
}

export function readPersistedLock(): boolean {
  try { return sessionStorage.getItem(LOCKED_STORAGE_KEY) === "true"; } catch { return false; }
}

export function writePersistedLock(locked: boolean): void {
  try {
    if (locked) sessionStorage.setItem(LOCKED_STORAGE_KEY, "true");
    else sessionStorage.removeItem(LOCKED_STORAGE_KEY);
  } catch {
  }
}

/**
 * Delegates to the shared rule, which fails CLOSED when the backgrounded-at time is missing.
 *
 * This copy used to fail open: a missing timestamp meant "do not lock". Call it only when the tab was
 * actually hidden — `CustomerApp` tracks that — so a fresh page load, which has no timestamp because
 * nothing was ever hidden, is not mistaken for a lost one.
 */
export function shouldLockAfterBackground(args: {
  mode: LockMode;
  backgroundedAt: number | null;
  now: number;
}): boolean {
  return sharedShouldLockAfterBackground(args);
}
