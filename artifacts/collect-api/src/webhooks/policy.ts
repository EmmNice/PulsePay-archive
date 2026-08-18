/**
 * Delivery retry policy.
 *
 * Pure functions over attempt counts and HTTP status codes. No clock, no database, no
 * network — so the escalation from "try again in 30 seconds" to "give up" to "disable
 * this endpoint" can be read and tested in one place.
 *
 * THE SHAPE OF THE PROBLEM
 *
 *   A merchant's endpoint is theirs, not ours. It will be down for deploys, briefly
 *   500, occasionally be pointed at a URL that no longer exists. So:
 *
 *   · a 2xx is delivered, full stop;
 *   · a transient failure is retried with capped exponential backoff, up to a limit,
 *     then EXHAUSTED — recorded as permanently failed for that event, not retried
 *     forever, because a queue that never lets go fills with one dead endpoint's
 *     backlog and starves everyone else;
 *   · a 410 Gone is terminal immediately, because that is the code whose documented
 *     meaning is "stop sending"; retrying it is ignoring an explicit instruction;
 *   · an endpoint that fails CONSECUTIVELY across many events is auto-disabled, because
 *     at that point it is not flapping, it is gone, and every new event it is
 *     subscribed to is wasted work.
 */

/** How many times one event is attempted against one endpoint before exhaustion. */
export const MAX_ATTEMPTS = 6;

/** Consecutive failures across events after which an endpoint is auto-disabled. */
export const AUTO_DISABLE_THRESHOLD = 15;

const BASE_DELAY_MS = 30_000; // 30s
const MAX_DELAY_MS = 6 * 60 * 60 * 1000; // 6h

export type DeliveryClassification =
  | { readonly kind: "delivered" }
  /** Retry later, unless attempts are exhausted. */
  | { readonly kind: "retry" }
  /** Stop now: the endpoint told us to (410), or attempts ran out. */
  | { readonly kind: "exhausted"; readonly reason: string };

/**
 * Classify the result of one attempt.
 *
 * `status` is the HTTP status the merchant returned, or null when the request never got
 * a response (timeout, DNS failure, connection refused). A null is retryable — the
 * endpoint may simply be mid-deploy.
 */
export function classifyDelivery(
  status: number | null,
  attemptNo: number,
): DeliveryClassification {
  if (status !== null && status >= 200 && status < 300) return { kind: "delivered" };

  if (status === 410) {
    // Gone. The documented "remove this webhook" signal. Retrying it disregards an
    // explicit instruction, so it is terminal on the first occurrence.
    return { kind: "exhausted", reason: "The endpoint returned 410 Gone." };
  }

  if (attemptNo >= MAX_ATTEMPTS) {
    return {
      kind: "exhausted",
      reason: `Gave up after ${MAX_ATTEMPTS} attempts. Last status: ${status ?? "no response"}.`,
    };
  }

  return { kind: "retry" };
}

/**
 * When to make the next attempt.
 *
 * Capped exponential: 30s, 60s, 2m, 4m, 8m, … up to 6h. The attempt number is the one
 * that JUST failed, so the first retry (after attempt 1) waits the base delay.
 *
 * Jitter is applied from an injected [0,1) value rather than `Math.random`, so a test is
 * deterministic and a real caller passes `Math.random()`. Jitter matters even here: a
 * provider-wide blip fails many deliveries at once, and without jitter they would all
 * retry in lockstep and hammer recovering endpoints in synchronised waves.
 */
export function nextRetryAt(attemptNo: number, now: Date, jitter = 0.5): Date {
  const exponential = Math.min(BASE_DELAY_MS * 2 ** (attemptNo - 1), MAX_DELAY_MS);
  // ±20% jitter, centred, so the expected delay is unchanged but the herd is spread.
  const spread = exponential * 0.2;
  const delay = exponential - spread + jitter * (2 * spread);
  return new Date(now.getTime() + delay);
}

/**
 * Whether a run of consecutive failures should disable the endpoint.
 *
 * Consecutive, not total: an endpoint that fails 15 times in a row is gone; one that
 * fails 15 times spread across a year of thousands of successful deliveries is healthy
 * and must not be disabled. A success resets the count, which is what makes it
 * "consecutive".
 */
export function shouldAutoDisable(consecutiveFailures: number): boolean {
  return consecutiveFailures >= AUTO_DISABLE_THRESHOLD;
}
