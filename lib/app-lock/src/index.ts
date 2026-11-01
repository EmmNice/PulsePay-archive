/**
 * When the app locks itself and asks for the PIN again.
 *
 * Shared by both clients. When the "backgrounded at" timestamp is missing (storage failed or was
 * cleared) the app locks: not knowing how long the customer was away is a reason to ask again.
 * Which delays a platform offers, and its default, stay with each client.
 */

export const LOCK_MODES = ["immediately", "1min", "3min", "5min", "15min", "30min", "never"] as const;
export type LockMode = (typeof LOCK_MODES)[number];

const MODE_DELAY_MS: Record<LockMode, number | null> = {
  immediately: 0,
  "1min": 60_000,
  "3min": 3 * 60_000,
  "5min": 5 * 60_000,
  "15min": 15 * 60_000,
  "30min": 30 * 60_000,
  never: null,
};

export const LOCK_MODE_LABELS: Record<LockMode, string> = {
  immediately: "Immediately",
  "1min": "After 1 minute",
  "3min": "After 3 minutes",
  "5min": "After 5 minutes",
  "15min": "After 15 minutes",
  "30min": "After 30 minutes",
  never: "Never",
};

export function isLockMode(value: unknown): value is LockMode {
  return typeof value === "string" && (LOCK_MODES as readonly string[]).includes(value);
}

/**
 * Milliseconds away before locking, or null for "never".
 *
 * An unrecognised mode (a corrupted setting, or a value from a newer build) locks immediately.
 * A plain lookup would return `undefined`, every comparison with it is false, and the app would never lock.
 */
export function lockDelayFor(mode: LockMode): number | null {
  return isLockMode(mode) ? MODE_DELAY_MS[mode] : 0;
}

/**
 * A short absence (a notification shade, a permission dialog, the OS share sheet) is not treated as
 * leaving the app, even under "Immediately".
 */
export const TRANSIENT_ABSENCE_GRACE_MS = 10_000;

export function effectiveBackgroundDelayFor(mode: LockMode): number | null {
  const delay = lockDelayFor(mode);
  if (delay === null) return null;
  return Math.max(delay, TRANSIENT_ABSENCE_GRACE_MS);
}

/**
 * Whether to lock on returning from the background. Call it only when the app was backgrounded.
 *
 * Fails closed when there is no recorded timestamp or the timestamp is in the future (the clock moved
 * backwards), since we cannot tell how long the customer was gone.
 */
export function shouldLockAfterBackground(input: {
  mode: LockMode;
  backgroundedAt: number | null;
  now: number;
}): boolean {
  const delay = effectiveBackgroundDelayFor(input.mode);
  if (delay === null) return false;
  if (input.backgroundedAt === null) return true;
  if (input.backgroundedAt > input.now) return true;
  return input.now - input.backgroundedAt >= delay;
}

/** Leaving the app open but untouched. "Immediately" and "never" do not idle-lock. */
export function idleLockDelayFor(mode: LockMode): number | null {
  const delay = lockDelayFor(mode);
  if (delay === null || delay === 0) return null;
  return delay;
}

export const IDLE_CHECK_INTERVAL_MS = 5_000;
export const TRANSIENT_INACTIVE_GRACE_MS = 1_500;

export function idleLockDeadline(mode: LockMode): number | null {
  const delay = idleLockDelayFor(mode);
  return delay === null ? null : delay + IDLE_CHECK_INTERVAL_MS;
}

export function shouldLockAfterIdle(input: {
  mode: LockMode;
  lastActivityAt: number | null;
  now: number;
}): boolean {
  const delay = idleLockDelayFor(input.mode);
  if (delay === null) return false;
  if (input.lastActivityAt === null) return false;
  if (input.lastActivityAt > input.now) return false;
  return input.now - input.lastActivityAt >= delay;
}
