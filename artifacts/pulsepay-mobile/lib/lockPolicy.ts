/**
 * App-lock policy — pure decisions, no platform dependencies.
 *
 * Deliberately imports nothing. `appLock.ts` needs `react-native` and
 * `expo-local-authentication`, and React Native ships Flow-typed source that a
 * plain bundler cannot parse — so anything importing it is untestable outside a
 * native runtime. The rules that decide whether the app is locked are the part
 * most worth testing, so they live here where a test can reach them. The web app
 * splits `features/security/lockPolicy.ts` from its React gate for the same
 * reason.
 */

export const LOCK_MODES = ["immediately", "1min", "5min", "15min", "30min", "never"] as const;
export type LockMode = (typeof LOCK_MODES)[number];

/**
 * Locking immediately is the default.
 *
 * A banking app returning from the background is the moment a shoulder-surfer, or
 * whoever picked the handset up, gets a free look at somebody's balance. The web
 * app defaults the same way.
 */
export const DEFAULT_LOCK_MODE: LockMode = "immediately";

const MODE_DELAY_MS: Record<LockMode, number | null> = {
  immediately: 0,
  "1min": 60_000,
  "5min": 5 * 60_000,
  "15min": 15 * 60_000,
  "30min": 30 * 60_000,
  // null means "do not lock on background at all".
  never: null,
};

export const LOCK_MODE_LABELS: Record<LockMode, string> = {
  immediately: "Immediately",
  "1min": "After 1 minute",
  "5min": "After 5 minutes",
  "15min": "After 15 minutes",
  "30min": "After 30 minutes",
  never: "Never",
};

export function isLockMode(value: unknown): value is LockMode {
  return typeof value === "string" && (LOCK_MODES as readonly string[]).includes(value);
}

/** How long the app may sit in the background before it locks. `null` = never. */
export function lockDelayFor(mode: LockMode): number | null {
  return MODE_DELAY_MS[mode];
}

/**
 * Should the app be locked, given when it went into the background?
 *
 * `backgroundedAt` comes from persisted storage, not from an in-memory timer — a
 * timer stops when the process is suspended, which is exactly what makes a timed
 * lock defeatable by killing the app.
 */
export function shouldLockAfterBackground(input: {
  mode: LockMode;
  backgroundedAt: number | null;
  now: number;
}): boolean {
  const delay = lockDelayFor(input.mode);
  if (delay === null) return false;
  /*
   * No record of being backgrounded. That is a fresh launch, or a store that was
   * cleared — and a banking app starts locked. Reading a missing timestamp as
   * "recently active" is the failure direction that hands over an open session on
   * every cold start.
   */
  if (input.backgroundedAt === null) return true;
  /*
   * A timestamp in the future means the clock moved or the value was tampered
   * with. Not evidence of recent activity; without this branch, writing a
   * far-future value would keep the app permanently unlocked.
   */
  if (input.backgroundedAt > input.now) return true;
  return input.now - input.backgroundedAt >= delay;
}
