import { describe, expect, it } from "vitest";
import {
  BACKOFF_MS,
  MAX_ATTEMPTS,
  MAX_BODY_CHARS,
  MAX_TITLE_CHARS,
  dispositionForCode,
  nextAttemptDelayMs,
  shouldDisableToken,
  shouldRetry,
  shouldRetryHttpStatus,
  truncateForPush,
} from "../pushErrors";

/**
 * One branch in here deletes rows. Getting its condition wrong empties the device
 * table, and a push token can only be reissued by the client — so every customer would
 * have to reopen the app before they could be reached again. That is why this file
 * enumerates rather than samples.
 */

describe("a dead device", () => {
  it("is disabled on DeviceNotRegistered", () => {
    const disposition = dispositionForCode("DeviceNotRegistered");
    expect(disposition.action).toBe("disable_token");
    expect(shouldDisableToken(disposition)).toBe(true);
    expect(shouldRetry(disposition)).toBe(false);
  });
});

describe("our own misconfiguration must not delete anybody's token", () => {
  /*
   * MismatchSenderId and InvalidCredentials are reported per message, exactly like
   * DeviceNotRegistered, and mean the opposite: the credentials on OUR side are wrong.
   * Every message in the batch carries one. Treating them as a dead device would clear
   * the whole table on the first send after a bad deploy.
   */
  it.each(["MismatchSenderId", "InvalidCredentials"])(
    "%s retries without disabling the token",
    (code) => {
      const disposition = dispositionForCode(code);
      expect(disposition.action).toBe("retry_config_fault");
      expect(shouldDisableToken(disposition)).toBe(false);
      expect(shouldRetry(disposition)).toBe(true);
    },
  );

  it("says which variable is at fault, not just that something failed", () => {
    expect(dispositionForCode("MismatchSenderId").reason).toMatch(/sender id/i);
    expect(dispositionForCode("InvalidCredentials").reason).toMatch(/credential/i);
    // Both must warn against the destructive reading.
    expect(dispositionForCode("MismatchSenderId").reason).toMatch(/do not clear/i);
    expect(dispositionForCode("InvalidCredentials").reason).toMatch(/do not clear/i);
  });
});

describe("transient and permanent failures are separated", () => {
  it("retries a rate limit", () => {
    const disposition = dispositionForCode("MessageRateExceeded");
    expect(disposition.action).toBe("retry");
    expect(shouldDisableToken(disposition)).toBe(false);
  });

  it("abandons an oversized message rather than looping on it", () => {
    // The same payload will be the same size on the next attempt.
    const disposition = dispositionForCode("MessageTooBig");
    expect(disposition.action).toBe("abandon");
    expect(shouldRetry(disposition)).toBe(false);
    expect(shouldDisableToken(disposition)).toBe(false);
  });

  /*
   * Expo adds error codes. The failure direction matters: retrying something permanent
   * wastes five attempts, abandoning something transient loses a notification about
   * money.
   */
  it("retries an unrecognised code and names it", () => {
    const disposition = dispositionForCode("SomeFutureExpoError");
    expect(disposition.action).toBe("retry");
    expect(disposition.reason).toContain("SomeFutureExpoError");
    expect(shouldDisableToken(disposition)).toBe(false);
  });

  it("retries when there is no code at all", () => {
    expect(dispositionForCode(undefined).action).toBe("retry");
    expect(dispositionForCode(undefined, "socket hang up").reason).toBe("socket hang up");
  });

  it("never disables a token for anything but DeviceNotRegistered", () => {
    const codes = [
      "MessageTooBig",
      "MessageRateExceeded",
      "MismatchSenderId",
      "InvalidCredentials",
      "SomethingElse",
      undefined,
    ];
    for (const code of codes) {
      expect(shouldDisableToken(dispositionForCode(code)), String(code)).toBe(false);
    }
  });
});

describe("HTTP status handling", () => {
  it("retries a rate limit and server errors", () => {
    for (const status of [429, 500, 502, 503, 504]) {
      expect(shouldRetryHttpStatus(status), String(status)).toBe(true);
    }
  });

  it("does not retry a request that is simply wrong", () => {
    // Repeating a malformed body or a bad access token cannot help.
    for (const status of [400, 401, 403, 404, 422]) {
      expect(shouldRetryHttpStatus(status), String(status)).toBe(false);
    }
  });
});

describe("the retry schedule", () => {
  it("is the approved 1m, 5m, 25m, 2h, 10h", () => {
    expect(BACKOFF_MS).toEqual([
      60_000,
      5 * 60_000,
      25 * 60_000,
      2 * 60 * 60_000,
      10 * 60 * 60_000,
    ]);
    // One initial send plus a retry per step.
    expect(MAX_ATTEMPTS).toBe(6);
  });

  /*
   * Indexed by the FAILURE COUNT, which is what the worker passes and is never 0 once a
   * failure has been recorded.
   *
   * The earlier version of this test asserted `nextAttemptDelayMs(0) === 60_000` and
   * passed while the implementation was wrong: it indexed `BACKOFF_MS[attempts]`, so the
   * first retry waited 5 minutes, the 1-minute step was unreachable, and the 10-hour step
   * never ran. Testing an input production cannot produce is how that survived. Every
   * case below is a real failure count.
   */
  it("waits one minute after the first failure", () => {
    expect(nextAttemptDelayMs(1)).toBe(60_000);
  });

  it("hands out each step in order, and uses every one of them", () => {
    const used = [1, 2, 3, 4, 5].map((attempts) => nextAttemptDelayMs(attempts));
    expect(used).toEqual([...BACKOFF_MS]);
  });

  it("gives up after the last step", () => {
    // null is how the worker is told to abandon rather than reschedule.
    expect(nextAttemptDelayMs(BACKOFF_MS.length + 1)).toBeNull();
    expect(nextAttemptDelayMs(MAX_ATTEMPTS)).toBeNull();
    expect(nextAttemptDelayMs(MAX_ATTEMPTS + 7)).toBeNull();
  });

  it("increases, so a provider outage is backed off rather than hammered", () => {
    for (let i = 1; i < BACKOFF_MS.length; i += 1) {
      expect(BACKOFF_MS[i]).toBeGreaterThan(BACKOFF_MS[i - 1]);
    }
  });
});

describe("payload truncation", () => {
  it("leaves anything within the limit untouched", () => {
    expect(truncateForPush("Card Spend 💳", MAX_TITLE_CHARS)).toBe("Card Spend 💳");
  });

  it("brings an overlong body within the limit, ellipsis included", () => {
    const long = "x".repeat(MAX_BODY_CHARS + 250);
    const result = truncateForPush(long, MAX_BODY_CHARS);
    // The ellipsis must not push it back over the limit.
    expect(result.length).toBeLessThanOrEqual(MAX_BODY_CHARS);
    expect(result.endsWith("…")).toBe(true);
  });

  it("handles a limit of zero without throwing", () => {
    expect(() => truncateForPush("abc", 0)).not.toThrow();
  });
});
