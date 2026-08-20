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

export const LOCK_MODES = ["immediately", "1min", "3min", "5min", "15min", "30min", "never"] as const;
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
  "3min": 3 * 60_000,
  "5min": 5 * 60_000,
  "15min": 15 * 60_000,
  "30min": 30 * 60_000,
  // null means "do not lock on background at all".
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

/**
 * How long a transient non-active state is tolerated before it counts as leaving.
 *
 * ## Why this is needed
 *
 * The gate used to record "the app was backgrounded" the instant AppState went to
 * `inactive`, and `inactive` is not the same thing as leaving. Both platforms
 * pass through it for things that happen WHILE the customer is still using the
 * app: taking a screenshot, pulling down the notification shade, an incoming-call
 * banner, Control Centre, a permission sheet, and the OS biometric dialog itself.
 * With the default `immediately` mode that meant a screenshot locked the app —
 * reported as the lock demanding biometrics "even when I don't go" anywhere.
 *
 * So `inactive` now only starts a short fuse. Return to `active` before it burns
 * and nothing was ever recorded, so nothing locks. A genuine departure either
 * reaches `background` (recorded at once, no fuse) or stays inactive past this
 * window.
 *
 * 1.5s is comfortably longer than a screenshot flash or a shade peek, and short
 * enough that it cannot be used to read a balance — the screen is still the
 * customer's own, in their hand, during it.
 */
export const TRANSIENT_INACTIVE_GRACE_MS = 1_500;

/**
 * The idle timeout for a FOREGROUNDED app, or null when the mode has none.
 *
 * ## Why this exists separately
 *
 * The lock-timing setting only ever affected backgrounding, so choosing "After 1
 * minute" changed nothing a customer could observe while using the app: the
 * session stayed open on screen indefinitely as long as the app was never
 * switched away from. That is not what the setting says, and it is not what a
 * bank does — an unattended handset on a desk is the case an idle timeout is for.
 *
 * `immediately` returns null deliberately. A zero-delay idle timer would lock the
 * app while it is being read, which is unusable; that mode means "lock as soon as
 * I leave", and its background rule already delivers exactly that.
 *
 * `never` returns null because the customer opted out.
 */
export function idleLockDelayFor(mode: LockMode): number | null {
  const delay = MODE_DELAY_MS[mode];
  if (delay === null || delay === 0) return null;
  return delay;
}

/**
 * Should a foregrounded app lock because nothing has been touched?
 *
 * `lastActivityAt` is wall-clock, so this stays correct across a suspension: the
 * comparison is against elapsed real time rather than a countdown that a
 * suspended process would silently stop advancing.
 */
export function shouldLockAfterIdle(input: {
  mode: LockMode;
  lastActivityAt: number | null;
  now: number;
}): boolean {
  const delay = idleLockDelayFor(input.mode);
  if (delay === null) return false;
  // Never observed any activity — do not lock a screen somebody may be reading.
  // A cold start is already handled by the background rule, which fails closed.
  if (input.lastActivityAt === null) return false;
  // Clock moved backwards, or a tampered value. Treat as no evidence of idling
  // rather than locking, which would be a denial of service on a wrong clock.
  if (input.lastActivityAt > input.now) return false;
  return input.now - input.lastActivityAt >= delay;
}

export function isLockMode(value: unknown): value is LockMode {
  return typeof value === "string" && (LOCK_MODES as readonly string[]).includes(value);
}

/**
 * How often the foreground idle check runs.
 *
 * It was 15 seconds, which made the shortest offered timeout — "After 1 minute" —
 * fire anywhere between 60 and 75 seconds. That is a quarter of the chosen duration
 * of slack on the setting a customer is most likely to be testing, and "I set one
 * minute and it didn't lock" is exactly how it reads.
 *
 * Five seconds bounds the error at 8% of the shortest timeout. It is a wall-clock
 * comparison, not a countdown, so the interval frequency costs nothing but the
 * comparison itself — and it only runs while the app is in the foreground.
 */
export const IDLE_CHECK_INTERVAL_MS = 5_000;

/**
 * How long after the chosen delay the lock should have engaged, worst case.
 *
 * Exposed so a test can assert the guarantee rather than the implementation detail:
 * whatever the tick, a mode's lock must land inside its delay plus one interval.
 */
export function idleLockDeadline(mode: LockMode): number | null {
  const delay = idleLockDelayFor(mode);
  return delay === null ? null : delay + IDLE_CHECK_INTERVAL_MS;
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
