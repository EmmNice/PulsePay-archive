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
    expect(nextEmailAttemptDelayMs(EMAIL_MAX_ATTEMPTS - 1)).not.toBeNull();
    expect(nextEmailAttemptDelayMs(EMAIL_MAX_ATTEMPTS)).toBeNull();
  });

  it("increases monotonically", () => {
    for (let i = 1; i < EMAIL_BACKOFF_MS.length; i += 1) {
      expect(EMAIL_BACKOFF_MS[i]).toBeGreaterThan(EMAIL_BACKOFF_MS[i - 1]);
    }
  });

  it("gives a rate-limited provider room, without outliving the event it describes", () => {
    expect(EMAIL_BACKOFF_MS[0]).toBeGreaterThanOrEqual(60_000);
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
    expect(dispositionForSend(failure({ skipped: "not_configured" })).action).toBe("retry");
    expect(dispositionForSend(failure({ skipped: "unsupported_provider" })).action).toBe("retry");
  });

  it("blocks rather than abandons when the environment guard refuses", () => {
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
