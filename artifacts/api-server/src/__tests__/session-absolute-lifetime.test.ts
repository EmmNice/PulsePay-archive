/**
 * A session must not be able to live forever just by being used regularly.
 *
 * The customer session is `rolling: true` with a 7-day `maxAge`, so every request
 * pushes the expiry a week out. That is deliberate — nobody should be signed out
 * of their bank mid-week — but on its own it means a session has no maximum age.
 * A cookie stolen once and used at least weekly stays valid indefinitely, and the
 * real owner never encounters a re-authentication prompt that would end it.
 *
 * See sessionLifetime.ts. These tests cover the decision function; the middleware
 * is a thin wrapper around it plus `session.destroy`.
 */
import { describe, it, expect, vi } from "vitest";
import {
  ABSOLUTE_SESSION_LIFETIME_MS,
  assessAbsoluteLifetime,
  enforceAbsoluteSessionLifetime,
} from "../sessionLifetime";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = 1_700_000_000_000;

describe("assessAbsoluteLifetime", () => {
  it("stamps a session that has never been stamped, rather than expiring it", () => {
    /*
     * These are the sessions that already existed when this shipped. Signing every
     * customer out on deploy buys nothing: the session is already reachable by
     * whoever holds it, and dating it from now still bounds it from here on.
     */
    expect(assessAbsoluteLifetime(undefined, NOW)).toEqual({ expired: false, stampIssuedAt: NOW });
    expect(assessAbsoluteLifetime(null, NOW)).toEqual({ expired: false, stampIssuedAt: NOW });
  });

  it("leaves a young session alone and does not re-stamp it", () => {
    // Re-stamping on every request would reset the clock and recreate the bug.
    const decision = assessAbsoluteLifetime(NOW - DAY, NOW);
    expect(decision.expired).toBe(false);
    expect(decision.stampIssuedAt).toBeNull();
  });

  it("expires a session at exactly the limit", () => {
    expect(assessAbsoluteLifetime(NOW - ABSOLUTE_SESSION_LIFETIME_MS, NOW).expired).toBe(true);
  });

  it("does not expire a session one millisecond before the limit", () => {
    expect(assessAbsoluteLifetime(NOW - ABSOLUTE_SESSION_LIFETIME_MS + 1, NOW).expired).toBe(false);
  });

  it("expires a session well past the limit", () => {
    expect(assessAbsoluteLifetime(NOW - 400 * DAY, NOW).expired).toBe(true);
  });

  it("re-stamps rather than trusts a future timestamp", () => {
    /*
     * Trusting it would grant an unbounded lifetime; expiring it would sign a
     * customer out over a clock skew. Re-stamping bounds the session without a
     * spurious sign-out.
     */
    const decision = assessAbsoluteLifetime(NOW + 10 * DAY, NOW);
    expect(decision.expired).toBe(false);
    expect(decision.stampIssuedAt).toBe(NOW);
  });

  it("re-stamps a non-numeric timestamp instead of trusting it", () => {
    // A store or a hand-edited row could hold anything.
    expect(assessAbsoluteLifetime(NaN, NOW).stampIssuedAt).toBe(NOW);
    expect(assessAbsoluteLifetime("nonsense" as unknown as number, NOW).stampIssuedAt).toBe(NOW);
  });

  it("is 30 days", () => {
    // Long enough that an active customer meets it monthly, short enough to bound
    // the value of a stolen cookie.
    expect(ABSOLUTE_SESSION_LIFETIME_MS).toBe(30 * DAY);
  });
});

describe("enforceAbsoluteSessionLifetime", () => {
  function mkRes() {
    const res: any = { statusCode: 0, body: undefined };
    res.status = (code: number) => {
      res.statusCode = code;
      return res;
    };
    res.json = (body: unknown) => {
      res.body = body;
      return res;
    };
    return res;
  }

  it("passes through when there is no session at all", () => {
    const next = vi.fn();
    enforceAbsoluteSessionLifetime({}, mkRes(), next);
    expect(next).toHaveBeenCalledOnce();
  });

  it("stamps but never expires an anonymous session", () => {
    /*
     * An anonymous session holds nothing worth bounding, and destroying it would
     * break `pendingReactivation` — the device-verification step legitimately
     * spans two requests before `userId` is ever set.
     */
    const session: any = { issuedAt: NOW - 400 * DAY };
    const next = vi.fn();
    const res = mkRes();
    enforceAbsoluteSessionLifetime({ session }, res, next);
    expect(next).toHaveBeenCalledOnce();
    expect(res.statusCode).toBe(0);
  });

  it("starts the clock on an unstamped anonymous session", () => {
    const session: any = {};
    enforceAbsoluteSessionLifetime({ session }, mkRes(), vi.fn());
    expect(typeof session.issuedAt).toBe("number");
  });

  it("lets an authenticated session inside the window through", () => {
    const session: any = { userId: "u1", issuedAt: Date.now() - DAY };
    const next = vi.fn();
    const res = mkRes();
    enforceAbsoluteSessionLifetime({ session }, res, next);
    expect(next).toHaveBeenCalledOnce();
    expect(res.statusCode).toBe(0);
  });

  it("destroys an over-age authenticated session and answers 401 SESSION_EXPIRED", () => {
    const destroy = vi.fn((cb: (e?: unknown) => void) => cb());
    const session: any = { userId: "u1", issuedAt: Date.now() - 400 * DAY, destroy };
    const next = vi.fn();
    const res = mkRes();

    enforceAbsoluteSessionLifetime({ session }, res, next);

    expect(destroy).toHaveBeenCalledOnce();
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.body).toMatchObject({ code: "SESSION_EXPIRED" });
  });

  it("still refuses the request when the store fails to destroy the session", () => {
    /*
     * Failing closed. Continuing would serve the request on a session already
     * judged too old, and a store error is not evidence that it is fine.
     */
    const destroy = vi.fn((cb: (e?: unknown) => void) => cb(new Error("store down")));
    const session: any = { userId: "u1", issuedAt: Date.now() - 400 * DAY, destroy };
    const next = vi.fn();
    const res = mkRes();

    enforceAbsoluteSessionLifetime({ session }, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
  });

  it("recognises a passport session as authenticated", () => {
    const destroy = vi.fn((cb: (e?: unknown) => void) => cb());
    const session: any = {
      passport: { user: "serialised" },
      issuedAt: Date.now() - 400 * DAY,
      destroy,
    };
    const res = mkRes();
    enforceAbsoluteSessionLifetime({ session }, res, vi.fn());
    expect(res.statusCode).toBe(401);
  });
});
