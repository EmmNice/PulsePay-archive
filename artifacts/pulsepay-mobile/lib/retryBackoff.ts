/**
 * lib/retryBackoff.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Backing off between retries of the launch session check.
 *
 * ## Why the launch screen needs this at all
 *
 * `ConnectionRetry` (app/index.tsx) is what a customer meets when `/api/auth/me` could not be
 * answered. Its Retry button called `initAuth()` immediately, every time, with nothing between
 * presses — and the failure it is shown for is almost always one that needs a moment: no signal, an
 * API mid-deploy, a captive portal. So the button invited a customer to hammer a request that could
 * not yet succeed, and each press cost a real round trip with a 45-second ceiling on a connection
 * that was already struggling.
 *
 * The first press stays immediate. That is deliberate and is the common case: somebody walks back
 * into signal, presses once, and is in. Only a press that has just FAILED arms a wait.
 *
 * ## Why this is a module and not four lines inside the component
 *
 * The screen it serves cannot be rendered in this suite — `app/index.tsx` imports `react-native`,
 * whose Flow entry point this project's Vitest transform cannot parse, which is why every screen
 * assertion in `lib/__tests__` is a source-text one. A schedule written inline would therefore be
 * untestable, and an untested backoff schedule is the sort of thing that ships capped at 30 minutes
 * instead of 30 seconds and locks a customer out of their own app.
 *
 * Pure, and takes `now` rather than reading the clock, so the countdown is testable without timers.
 */

/**
 * The wait after each consecutive failure, in milliseconds.
 *
 * Index 0 is the wait after the FIRST failed retry, so the initial press is always immediate. The
 * last entry is the cap and applies for ever after — 30 seconds, chosen because it is long enough
 * to stop a customer hammering a dead API and short enough that somebody watching the screen will
 * wait it out rather than force-quitting the app. A minute-plus cap would be indistinguishable from
 * a frozen button.
 */
export const RETRY_BACKOFF_STEPS_MS: readonly number[] = [2_000, 4_000, 8_000, 16_000, 30_000];

/** The state the screen keeps. `readyAt` is an instant, so a re-render cannot lose the countdown. */
export interface RetryBackoff {
  /** Consecutive failed retries so far. */
  failures: number;
  /** Epoch ms at which the button becomes pressable again. 0 means "now". */
  readyAt: number;
}

/** No failures yet: the first press goes straight through. */
export const NO_RETRY_BACKOFF: RetryBackoff = { failures: 0, readyAt: 0 };

/**
 * How long to wait after `failures` consecutive failures.
 *
 * Zero for a customer who has not failed a retry yet. Clamped to the last step, never extrapolated
 * — a doubling with no ceiling is how a backoff becomes a lockout.
 */
export function backoffDelayMs(failures: number): number {
  if (!Number.isFinite(failures) || failures < 1) return 0;
  const step = Math.min(Math.floor(failures), RETRY_BACKOFF_STEPS_MS.length) - 1;
  return RETRY_BACKOFF_STEPS_MS[step]!;
}

/** The state after a retry that did not get the customer in. */
export function afterFailedRetry(current: RetryBackoff, now: number): RetryBackoff {
  const failures = Math.max(0, Math.floor(current.failures)) + 1;
  return { failures, readyAt: now + backoffDelayMs(failures) };
}

/**
 * The state after a retry that worked: back to square one.
 *
 * A backoff that survives a success is a punishment rather than a protection — the next genuine
 * blip would open with a 30-second wait for no reason.
 */
export function afterSuccessfulRetry(): RetryBackoff {
  return NO_RETRY_BACKOFF;
}

/**
 * Whole seconds left before the button is pressable, rounded UP.
 *
 * Up, not down, because the label is a promise: rounding down shows "Retry in 0s" for most of the
 * final second, which reads as a stuck button. Zero means pressable now.
 */
export function retryWaitSeconds(backoff: RetryBackoff, now: number): number {
  const remaining = backoff.readyAt - now;
  if (!Number.isFinite(remaining) || remaining <= 0) return 0;
  return Math.ceil(remaining / 1000);
}

/**
 * What the button says.
 *
 * Text only, never a spinner: `launchWiring.test.ts` forbids `ActivityIndicator` anywhere in
 * `app/index.tsx`, because the whole point of the brand launch reveal was to remove the
 * spinner-on-an-empty-canvas that made the app feel slow. A word also says more than a spinner here
 * — a countdown tells the customer the button is waiting rather than broken, which a spinner cannot.
 */
export function retryButtonLabel(state: { retrying: boolean; waitSeconds: number }): string {
  if (state.retrying) return 'Trying…';
  if (state.waitSeconds > 0) return `Retry in ${state.waitSeconds}s`;
  return 'Retry';
}
