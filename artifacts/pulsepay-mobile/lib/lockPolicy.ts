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
 * Five minutes is the default.
 *
 * ## Why this is no longer one minute
 *
 * One minute was already the second attempt at this value, and it was still too short. The
 * report came back essentially unchanged: the app "just sometimes logs you out or removes
 * you from home and you need to put your password to enter". It is still not a logout — the
 * session is untouched and this gate is a privacy overlay — but that distinction belongs to
 * whoever wrote the code, not to the person holding the phone.
 *
 * One minute is shorter than a great many ordinary interruptions: reading the SMS with the
 * amount in it, checking the recipient's account number in WhatsApp, answering a call,
 * looking up a meter number. Each of those is a background transition or a foreground idle
 * period, and each one was met with a password prompt on return. A customer with no
 * biometrics enrolled types their full account password to get back to a screen they never
 * really left.
 *
 * ## Why five minutes is not a weakening of the control that matters
 *
 * This gate protects READING — a balance, a transaction list. It has never been what
 * protects money, and it must not be mistaken for it. Moving money already requires a fresh
 * proof independently of this: `requireRecentActivity` on the server refuses every money-out
 * route once a session has been idle for five minutes, and a transfer needs the transaction
 * PIN regardless. So the exposure being traded is "somebody who picks up an unlocked handset
 * within five minutes can see a balance" — against the handset's own lock screen, which is
 * the primary control for a phone somebody else is holding.
 *
 * Five minutes also matches the server's step-up window, so the two now agree instead of
 * the app lock firing five times before the server's own idle rule notices anything.
 *
 * `immediately` and `1min` both remain available for customers who want them.
 *
 * ## Why this is no longer `immediately`
 *
 * It was `immediately`, on the reasoning that returning from the background is when
 * a shoulder-surfer gets a free look at a balance. That reasoning is sound for a
 * handset somebody else picked up, and wrong for what actually happens all day:
 * the screen blanks on its timeout, a call comes in, the customer checks the amount
 * in a text message and comes straight back. Every one of those is a background
 * transition, and `immediately` met each with a password prompt.
 *
 * Reported as the app "logging me out if the screen goes blank or I enter another
 * place". Not a logout — the session was intact and this gate is only a privacy
 * overlay — but from the customer's side an app that demands a password every time
 * the screen times out is indistinguishable from one that signed them out, and it
 * is the kind of friction that stops somebody using an app to pay for things.
 *
 * One minute still locks an abandoned handset well before anybody has read
 * anything, and `immediately` remains available for customers who want it. The
 * grace window below covers the sub-second case for that mode too.
 *
 * The web app deliberately still defaults to `immediately`, and that divergence is
 * intentional rather than an oversight: a browser tab has no screen-blank problem to
 * speak of, and a desktop left logged in in a shared office is a worse exposure than
 * a phone in somebody's pocket. Do not "align" these without that argument changing.
 */
export const DEFAULT_LOCK_MODE: LockMode = "5min";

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
 * The floor under every background delay — a real absence this short is not leaving.
 *
 * ## Why the `inactive` fuse was not enough
 *
 * `TRANSIENT_INACTIVE_GRACE_MS` above guards the `inactive` state, and it works —
 * on iOS. React Native documents `inactive` as **iOS only**; Android transitions
 * straight from `active` to `background` and never reports `inactive` at all.
 *
 * So on Android none of that machinery ever ran. Every screenshot, notification
 * shade, permission dialog, camera hand-off and screen blank went directly to
 * `background`, was recorded as a departure, and locked the app on return. The
 * comment above describing screenshots as harmless was true only on one of the two
 * platforms we ship, and the reports came from the Android build.
 *
 * ## Why a floor rather than a second fuse
 *
 * A fuse on `background` cannot work: `background` on Android really can mean the
 * process is about to be frozen, and deferring the write risks never making it. The
 * timestamp must be written at once so a kill-and-relaunch still locks.
 *
 * So the record is always written, and the decision on RETURN forgives an absence
 * shorter than this. That keeps the fail-closed property — a missing timestamp still
 * locks, and so does a relaunch — while making a blink of a departure a non-event on
 * both platforms.
 *
 * Two seconds cannot be used to read anything: the app has to be foregrounded,
 * screenshotted or shade-peeked, and re-foregrounded inside it, and the screen is
 * showing the customer's own session the whole time. It is the same argument the
 * `inactive` fuse already makes, applied where Android can actually see it.
 */
export const TRANSIENT_ABSENCE_GRACE_MS = 2_000;

/**
 * The background delay actually enforced, with the transient-absence floor applied.
 *
 * `never` stays null. Every timed mode is already far above the floor, so this only
 * changes `immediately`, which is exactly the mode that was locking on a screenshot.
 */
export function effectiveBackgroundDelayFor(mode: LockMode): number | null {
  const delay = lockDelayFor(mode);
  if (delay === null) return null;
  return Math.max(delay, TRANSIENT_ABSENCE_GRACE_MS);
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
  // The FLOORED delay — see effectiveBackgroundDelayFor. A sub-two-second absence
  // is a screenshot or a screen blink, not the customer leaving.
  const delay = effectiveBackgroundDelayFor(input.mode);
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
