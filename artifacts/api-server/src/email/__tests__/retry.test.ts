/**
 * Retry classification and backoff, tested on their own.
 *
 * Separate from outbox.test.ts, which drives the same logic through the worker and a
 * database, because the two catch different mistakes. The integration suite proves the
 * worker behaves; this one proves the boundaries — the last backoff step, the first
 * one, and the point where the budget runs out — which the worker only ever reaches by
 * accident.
 *
 * That split is not theoretical. The push implementation's unit test asserted
 * `nextAttemptDelayMs(0)`, an input production never produces, and so missed an
 * off-by-one that made the entire first backoff step unreachable. Both suites exist
 * here for that reason, and the cases below use the inputs the worker actually passes.
 */

import { describe, it, expect } from "vitest";
import {
  EMAIL_BACKOFF_MS,
  EMAIL_MAX_ATTEMPTS,
  dispositionForSend,
  nextEmailAttemptDelayMs,
} from "../retry.js";
import type { SendResult } from "../types.js";

function failure(over: Partial<SendResult> = {}): SendResult {
  return { ok: false, providerMessageId: null, provider: "resend", ...over };
}

describe("nextEmailAttemptDelayMs", () => {
  it("waits the FIRST backoff step after the first failure", () => {
    /*
     * The regression. `attempts` counts the failure that just happened, so after one
     * failure it is 1 and the correct index is 0. Indexing `[attempts]` compiles, reads
     * naturally, and silently deletes the first step — which is exactly what happened
     * in the push worker.
     */
    expect(nextEmailAttemptDelayMs(1)).toBe(EMAIL_BACKOFF_MS[0]);
  });

  it("walks every step in order", () => {
    for (let i = 0; i < EMAIL_BACKOFF_MS.length; i += 1) {
      expect(nextEmailAttemptDelayMs(i + 1)).toBe(EMAIL_BACKOFF_MS[i]);
    }
  });

  it("gives up once the last step has been used", () => {
    expect(nextEmailAttemptDelayMs(EMAIL_BACKOFF_MS.length)).toBe(
      EMAIL_BACKOFF_MS[EMAIL_BACKOFF_MS.length - 1],
    );
    expect(nextEmailAttemptDelayMs(EMAIL_BACKOFF_MS.length + 1)).toBeNull();
  });

  it("derives the attempt budget from the steps, so no step is unreachable", () => {
    expect(EMAIL_MAX_ATTEMPTS).toBe(EMAIL_BACKOFF_MS.length + 1);
    // The last attempt permitted must still have had a wait scheduled before it.
    expect(nextEmailAttemptDelayMs(EMAIL_MAX_ATTEMPTS - 1)).not.toBeNull();
    expect(nextEmailAttemptDelayMs(EMAIL_MAX_ATTEMPTS)).toBeNull();
  });

  it("increases monotonically", () => {
    for (let i = 1; i < EMAIL_BACKOFF_MS.length; i += 1) {
      expect(EMAIL_BACKOFF_MS[i]).toBeGreaterThan(EMAIL_BACKOFF_MS[i - 1]);
    }
  });

  it("gives a rate-limited provider room, without outliving the event it describes", () => {
    // A first retry two minutes later, not seconds: hammering a 429 earns another 429.
    expect(EMAIL_BACKOFF_MS[0]).toBeGreaterThanOrEqual(60_000);
    // And the whole ladder stays inside a working day. An alert that lands a day after
    // the transaction is not a notification any more.
    const total = EMAIL_BACKOFF_MS.reduce((a, b) => a + b, 0);
    expect(total).toBeLessThanOrEqual(24 * 60 * 60_000);
    expect(total).toBeGreaterThanOrEqual(4 * 60 * 60_000);
  });
});

describe("dispositionForSend", () => {
  it("records a success", () => {
    expect(dispositionForSend({ ok: true, providerMessageId: "m1", provider: "resend" })).toEqual({
      action: "sent",
    });
  });

  it("retries an unexplained provider failure", () => {
    expect(dispositionForSend(failure({ error: "HTTP 500" })).action).toBe("retry");
  });

  it("abandons a missing recipient instead of retrying an address that cannot change", () => {
    expect(dispositionForSend(failure({ skipped: "no_recipient" })).action).toBe("abandon");
  });

  it("retries an unconfigured provider, because an operator can still fix it", () => {
    /*
     * Looks permanent, is not. The entire value of a durable queue is that mail queued
     * during a misconfiguration goes out once the variable is corrected — treating this
     * as permanent would mean the deploy that fixes email is also the one that discards
     * everything email failed to send.
     */
    expect(dispositionForSend(failure({ skipped: "not_configured" })).action).toBe("retry");
    expect(dispositionForSend(failure({ skipped: "unsupported_provider" })).action).toBe("retry");
  });

  it("blocks rather than abandons when the environment guard refuses", () => {
    /*
     * `abandoned` has to keep meaning "a real customer was never told", because that is
     * the status an operator is asked to investigate. On every developer machine the
     * guard refuses every row, so collapsing the two would make the alarming status the
     * normal one and train everybody to ignore it.
     */
    const d = dispositionForSend(failure({ skipped: "sandbox_blocked", error: "no sink" }));
    expect(d.action).toBe("blocked");
    expect(d.action === "blocked" && d.reason).toBe("no sink");
  });

  it("never returns `sent` for a failed result", () => {
    const skips = [
      undefined,
      "no_recipient",
      "not_configured",
      "unsupported_provider",
      "sandbox_blocked",
    ] as const;
    for (const skipped of skips) {
      expect(dispositionForSend(failure({ skipped })).action).not.toBe("sent");
    }
  });
});
