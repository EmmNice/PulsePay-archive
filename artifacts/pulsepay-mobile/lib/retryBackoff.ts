export const RETRY_BACKOFF_STEPS_MS: readonly number[] = [2_000, 4_000, 8_000, 16_000, 30_000];

export interface RetryBackoff {
  failures: number;
  readyAt: number;
}

export const NO_RETRY_BACKOFF: RetryBackoff = { failures: 0, readyAt: 0 };

export function backoffDelayMs(failures: number): number {
  if (!Number.isFinite(failures) || failures < 1) return 0;
  const step = Math.min(Math.floor(failures), RETRY_BACKOFF_STEPS_MS.length) - 1;
  return RETRY_BACKOFF_STEPS_MS[step]!;
}

export function afterFailedRetry(current: RetryBackoff, now: number): RetryBackoff {
  const failures = Math.max(0, Math.floor(current.failures)) + 1;
  return { failures, readyAt: now + backoffDelayMs(failures) };
}

export function afterSuccessfulRetry(): RetryBackoff {
  return NO_RETRY_BACKOFF;
}

export function retryWaitSeconds(backoff: RetryBackoff, now: number): number {
  const remaining = backoff.readyAt - now;
  if (!Number.isFinite(remaining) || remaining <= 0) return 0;
  return Math.ceil(remaining / 1000);
}

export function retryButtonLabel(state: { retrying: boolean; waitSeconds: number }): string {
  if (state.retrying) return 'Trying…';
  if (state.waitSeconds > 0) return `Retry in ${state.waitSeconds}s`;
  return 'Retry';
}
