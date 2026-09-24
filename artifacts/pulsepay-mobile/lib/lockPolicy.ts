export const LOCK_MODES = ["immediately", "1min", "3min", "5min", "15min", "30min", "never"] as const;
export type LockMode = (typeof LOCK_MODES)[number];

export const DEFAULT_LOCK_MODE: LockMode = "5min";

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

export const TRANSIENT_INACTIVE_GRACE_MS = 1_500;

export function idleLockDelayFor(mode: LockMode): number | null {
  const delay = MODE_DELAY_MS[mode];
  if (delay === null || delay === 0) return null;
  return delay;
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

export function isLockMode(value: unknown): value is LockMode {
  return typeof value === "string" && (LOCK_MODES as readonly string[]).includes(value);
}

export const IDLE_CHECK_INTERVAL_MS = 5_000;

export function idleLockDeadline(mode: LockMode): number | null {
  const delay = idleLockDelayFor(mode);
  return delay === null ? null : delay + IDLE_CHECK_INTERVAL_MS;
}

export function lockDelayFor(mode: LockMode): number | null {
  return MODE_DELAY_MS[mode];
}

export const TRANSIENT_ABSENCE_GRACE_MS = 2_000;

export function effectiveBackgroundDelayFor(mode: LockMode): number | null {
  const delay = lockDelayFor(mode);
  if (delay === null) return null;
  return Math.max(delay, TRANSIENT_ABSENCE_GRACE_MS);
}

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
