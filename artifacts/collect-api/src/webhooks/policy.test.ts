/**
 * Retry policy tests.
 *
 * Pure, so every escalation rule is pinned without a database or a clock. The rules read
 * simply and each guards a specific way a naive retry loop misbehaves.
 */
import { describe, expect, it } from "vitest";
import {
  AUTO_DISABLE_THRESHOLD,
  MAX_ATTEMPTS,
  classifyDelivery,
  nextRetryAt,
  shouldAutoDisable,
} from "./policy.js";

describe("classifying an attempt", () => {
  it("treats any 2xx as delivered", () => {
    for (const status of [200, 201, 202, 204]) {
      expect(classifyDelivery(status, 1).kind, String(status)).toBe("delivered");
    }
  });

  it("retries a transient failure until the attempt limit", () => {
    expect(classifyDelivery(500, 1).kind).toBe("retry");
    expect(classifyDelivery(503, MAX_ATTEMPTS - 1).kind).toBe("retry");
    // The last permitted attempt exhausts rather than retrying into nothing.
    expect(classifyDelivery(500, MAX_ATTEMPTS).kind).toBe("exhausted");
  });

  it("retries when there was no response at all", () => {
    // A timeout or refused connection is null, and is retryable — the endpoint may be
    // mid-deploy. It is not a permanent failure.
    expect(classifyDelivery(null, 1).kind).toBe("retry");
  });

  it("stops immediately on 410 Gone", () => {
    /*
     * 410 is the documented "remove this webhook" signal. Retrying it ignores an explicit
     * instruction, so it is terminal on the first occurrence rather than after the usual
     * attempts.
     */
    const result = classifyDelivery(410, 1);
    expect(result.kind).toBe("exhausted");
    if (result.kind === "exhausted") expect(result.reason).toMatch(/410/);
  });

  it("records why it gave up", () => {
    const result = classifyDelivery(500, MAX_ATTEMPTS);
    if (result.kind !== "exhausted") throw new Error("expected exhausted");
    expect(result.reason).toMatch(/Gave up after/);
  });
});

describe("backoff", () => {
  it("grows exponentially and is bounded", () => {
    // Later attempts wait longer, up to the 6-hour cap; a runaway endpoint is retried
    // rarely rather than never and rarely rather than constantly.
    const base = nextRetryAt(1, new Date(0), 0.5).getTime();
    const later = nextRetryAt(4, new Date(0), 0.5).getTime();
    const capped = nextRetryAt(20, new Date(0), 0.5).getTime();
    expect(later).toBeGreaterThan(base);
    expect(capped).toBeLessThanOrEqual(6 * 60 * 60 * 1000 * 1.2 + 1);
  });

  it("spreads the herd with jitter", () => {
    /*
     * A provider-wide blip fails many deliveries at once. Without jitter they would all
     * retry in the same instant and hammer recovering endpoints in synchronised waves, so
     * two deliveries with the same attempt number but different jitter land at different
     * times.
     */
    const low = nextRetryAt(3, new Date(0), 0).getTime();
    const high = nextRetryAt(3, new Date(0), 1).getTime();
    expect(high).toBeGreaterThan(low);
  });

  it("keeps the expected delay centred on the exponential value", () => {
    // Jitter is ±20% around the exponential, so the midpoint jitter reproduces the
    // undithered delay — the herd is spread without the average drifting.
    const mid = nextRetryAt(1, new Date(0), 0.5).getTime();
    expect(mid).toBe(30_000);
  });
});

describe("auto-disable", () => {
  it("disables only after a run of consecutive failures", () => {
    expect(shouldAutoDisable(AUTO_DISABLE_THRESHOLD - 1)).toBe(false);
    expect(shouldAutoDisable(AUTO_DISABLE_THRESHOLD)).toBe(true);
  });
});
