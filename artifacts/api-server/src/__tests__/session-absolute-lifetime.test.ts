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
    expect(assessAbsoluteLifetime(undefined, NOW)).toEqual({ expired: false, stampIssuedAt: NOW });
    expect(assessAbsoluteLifetime(null, NOW)).toEqual({ expired: false, stampIssuedAt: NOW });
  });

  it("leaves a young session alone and does not re-stamp it", () => {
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
    const decision = assessAbsoluteLifetime(NOW + 10 * DAY, NOW);
    expect(decision.expired).toBe(false);
    expect(decision.stampIssuedAt).toBe(NOW);
  });

  it("re-stamps a non-numeric timestamp instead of trusting it", () => {
    expect(assessAbsoluteLifetime(NaN, NOW).stampIssuedAt).toBe(NOW);
    expect(assessAbsoluteLifetime("nonsense" as unknown as number, NOW).stampIssuedAt).toBe(NOW);
  });

  it("is 30 days", () => {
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
