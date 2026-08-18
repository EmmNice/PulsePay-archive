/**
 * Per-credential rate limiting.
 *
 * Keyed on the API key or session, NOT on the IP address, and placed after
 * authentication so it can be. One merchant's traffic then cannot exhaust another's
 * budget, and a shared NAT does not put every merchant behind one office router into
 * the same bucket.
 *
 * A HONEST LIMITATION, RECORDED RATHER THAN HIDDEN
 *
 *   The default store is in-memory and therefore PER PROCESS. Across N instances the
 *   effective limit is N × max. That is a real weakness and it is stated here, in the
 *   handoff document, and in `IMPLEMENTATION-STATUS.md` rather than left for somebody
 *   to discover from a load test.
 *
 *   It is shipped anyway because the alternative — waiting for Redis before any limit
 *   exists — leaves the API with no limit at all, and N × max is strictly better than
 *   unbounded. `RateLimiter` is an interface so a shared store is a constructor
 *   argument, not a rewrite. Per-IP limiting for unauthenticated surfaces is Phase 14,
 *   where the brute-force work lives.
 */
import { errors } from "../errors.js";
import type { Middleware, Next, RateLimitDecision, RateLimiter, RequestContext } from "../pipeline.js";

interface Window {
  count: number;
  resetAt: number;
}

/**
 * A fixed-window counter.
 *
 * Fixed rather than sliding because the failure mode is understood and acceptable: up
 * to 2 × max requests can land across a window boundary. A sliding window needs
 * per-request timestamps, which is more memory and more code for a guarantee this
 * limit does not need — it exists to stop runaway loops and scraping, not to meter
 * billing.
 */
export function memoryRateLimiter(max: number, windowMs: number): RateLimiter {
  const windows = new Map<string, Window>();

  return {
    consume(key: string, now: Date): RateLimitDecision {
      const timestamp = now.getTime();

      /*
       * Opportunistic eviction.
       *
       * Without it the map grows once per distinct key forever, which for a per-key
       * limiter is a slow leak proportional to the number of credentials ever seen —
       * and an unbounded map reachable by an authenticated caller is a memory-exhaustion
       * path. Bounded work per call so a large map cannot make one request slow.
       */
      if (windows.size > 10_000) {
        let examined = 0;
        for (const [existing, window] of windows) {
          if (window.resetAt <= timestamp) windows.delete(existing);
          if ((examined += 1) >= 100) break;
        }
      }

      const current = windows.get(key);
      if (!current || current.resetAt <= timestamp) {
        windows.set(key, { count: 1, resetAt: timestamp + windowMs });
        return { allowed: true, retryAfterSeconds: 0 };
      }

      current.count += 1;
      if (current.count > max) {
        return {
          allowed: false,
          // Rounded up, so a caller obeying it exactly does not arrive one millisecond
          // early and get refused again.
          retryAfterSeconds: Math.max(1, Math.ceil((current.resetAt - timestamp) / 1000)),
        };
      }
      return { allowed: true, retryAfterSeconds: 0 };
    },
  };
}

export const rateLimit: Middleware = {
  name: "rateLimit",
  async run(context: RequestContext, next: Next) {
    const { actor, deps, request } = context;

    /*
     * An unauthenticated request is not limited here.
     *
     * There is nothing stable to key on, and keying on IP would put the provider's
     * webhook deliveries — which all arrive from a small set of addresses — into one
     * bucket that a busy day would exhaust, dropping real payment notifications. The
     * webhook path has its own protection: an unauthenticated delivery is rejected
     * before it touches the database, and deduplication is a unique constraint.
     */
    if (!actor) return next(context);

    const key =
      actor.kind === "api_key"
        ? `key:${actor.apiKeyId}`
        : `user:${actor.businessUserId}`;

    const decision = deps.rateLimiter.consume(key, deps.now());
    if (!decision.allowed) {
      // `retryAfterSeconds` reaches the caller both as a header and in the body, so a
      // client that reads either behaves correctly.
      throw errors.rateLimited(decision.retryAfterSeconds);
    }

    void request;
    return next(context);
  },
};
