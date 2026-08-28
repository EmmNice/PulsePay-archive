/**
 * Subscription billing policy — pure-function coverage.
 *
 * The dunning ladder and the cycle key are the two pieces of this design that
 * everything else depends on being exactly right, and both are pure, so they can be
 * pinned without a database.
 */
import { describe, it, expect } from "vitest";

import {
  DUNNING_SCHEDULE_HOURS,
  MAX_ATTEMPTS_PER_CYCLE,
  advanceDueDate,
  cycleKeyFor,
  isSupportedFrequency,
  nextRetryAfter,
  SUPPORTED_FREQUENCIES,
} from "../policy";

describe("the dunning ladder", () => {
  const from = new Date("2026-03-01T09:00:00.000Z");

  it("allows one attempt more than it has rungs", () => {
    // The first attempt is not a retry, so the budget is rungs + 1.
    expect(MAX_ATTEMPTS_PER_CYCLE).toBe(DUNNING_SCHEDULE_HOURS.length + 1);
  });

  it("schedules each retry at its stated interval from the failure", () => {
    const hours = (d: Date) => (d.getTime() - from.getTime()) / 3_600_000;
    expect(hours(nextRetryAfter(1, from)!)).toBe(DUNNING_SCHEDULE_HOURS[0]);
    expect(hours(nextRetryAfter(2, from)!)).toBe(DUNNING_SCHEDULE_HOURS[1]);
    expect(hours(nextRetryAfter(3, from)!)).toBe(DUNNING_SCHEDULE_HOURS[2]);
    expect(hours(nextRetryAfter(4, from)!)).toBe(DUNNING_SCHEDULE_HOURS[3]);
  });

  it("returns null once the ladder is spent, which is the signal to give up", () => {
    // A schedule that never ends is the silent-infinite-retry behaviour this
    // replaced, so the boundary matters more than the individual intervals.
    expect(nextRetryAfter(DUNNING_SCHEDULE_HOURS.length + 1, from)).toBeNull();
    expect(nextRetryAfter(99, from)).toBeNull();
  });

  it("front-loads the schedule", () => {
    // Most failures are a customer who has not topped up yet, so the early retries
    // are close together and the interval widens rather than hammering a wallet that
    // is plainly not going to be funded.
    expect(DUNNING_SCHEDULE_HOURS[0]).toBeLessThan(DUNNING_SCHEDULE_HOURS[1]);
    expect(DUNNING_SCHEDULE_HOURS.at(-1)).toBeGreaterThan(DUNNING_SCHEDULE_HOURS[0]);
  });

  it("spans several days in total, so a payday is likely to fall inside it", () => {
    const total = DUNNING_SCHEDULE_HOURS.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThanOrEqual(72);
  });
});

describe("the cycle key", () => {
  it("is date-only, so every attempt at one cycle computes the same key", () => {
    // This is the whole point: the key is the idempotency token, and an attempt made
    // in a different hour must not mint a different one.
    const morning = cycleKeyFor(new Date("2026-03-01T00:30:00.000Z"));
    const evening = cycleKeyFor(new Date("2026-03-01T23:45:00.000Z"));
    expect(morning).toBe("2026-03-01");
    expect(evening).toBe("2026-03-01");
  });

  it("accepts a string as readily as a Date", () => {
    expect(cycleKeyFor("2026-12-25T12:00:00.000Z")).toBe("2026-12-25");
  });

  it("changes when the cycle does", () => {
    expect(cycleKeyFor(new Date("2026-03-01T00:00:00.000Z"))).not.toBe(
      cycleKeyFor(new Date("2026-04-01T00:00:00.000Z")),
    );
  });
});

describe("advancing the due date", () => {
  const march1 = new Date("2026-03-01T09:00:00.000Z");

  it("advances by the stated period", () => {
    expect(advanceDueDate(march1, "daily").toISOString()).toBe("2026-03-02T09:00:00.000Z");
    expect(advanceDueDate(march1, "weekly").toISOString()).toBe("2026-03-08T09:00:00.000Z");
    expect(advanceDueDate(march1, "monthly").toISOString()).toBe("2026-04-01T09:00:00.000Z");
    expect(advanceDueDate(march1, "yearly").toISOString()).toBe("2027-03-01T09:00:00.000Z");
  });

  it("does not mutate the date it was given", () => {
    const before = march1.toISOString();
    advanceDueDate(march1, "monthly");
    expect(march1.toISOString()).toBe(before);
  });

  it("THROWS on an unrecognised frequency instead of returning it unchanged", () => {
    /*
     * The old code was a chain of if/else with no final else, so an unknown
     * frequency left the date exactly where it was — and the biller then found the
     * subscription permanently due and re-charged it on every pass. One corrupt
     * string became a repeating debit, which is why this must be loud.
     */
    expect(() => advanceDueDate(march1, "fortnightly")).toThrow(/Unsupported subscription frequency/);
    expect(() => advanceDueDate(march1, "")).toThrow();
  });

  it("agrees with isSupportedFrequency about what it can advance", () => {
    for (const f of SUPPORTED_FREQUENCIES) {
      expect(isSupportedFrequency(f)).toBe(true);
      expect(() => advanceDueDate(march1, f)).not.toThrow();
    }
    expect(isSupportedFrequency("fortnightly")).toBe(false);
  });
});
