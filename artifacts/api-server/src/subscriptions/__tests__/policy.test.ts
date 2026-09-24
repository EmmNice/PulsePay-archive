import { describe, it, expect } from "vitest";

import {
  DUNNING_SCHEDULE_HOURS,
  MAX_ATTEMPTS_PER_CYCLE,
  advanceDueDate,
  cycleKeyFor,
  DUNNING_WINDOW_HOURS,
  isPausable,
  isResumable,
  isSupportedFrequency,
  nextRetryAfter,
  SUBSCRIPTION_STATUS,
  SUPPORTED_FREQUENCIES,
} from "../policy";

describe("pause and resume are distinct from suspend and cancel", () => {
  it("a customer can pause something that is billing", () => {
    expect(isPausable(SUBSCRIPTION_STATUS.ACTIVE)).toBe(true);
    expect(isPausable(SUBSCRIPTION_STATUS.PAST_DUE)).toBe(true);
  });

  it("a customer cannot pause what is already stopped", () => {
    expect(isPausable(SUBSCRIPTION_STATUS.PAUSED)).toBe(false);
    expect(isPausable(SUBSCRIPTION_STATUS.SUSPENDED)).toBe(false);
    expect(isPausable(SUBSCRIPTION_STATUS.CANCELLED)).toBe(false);
  });

  it("BOTH a customer pause and an engine suspend can be resumed", () => {
    expect(isResumable(SUBSCRIPTION_STATUS.PAUSED)).toBe(true);
    expect(isResumable(SUBSCRIPTION_STATUS.SUSPENDED)).toBe(true);
  });

  it("cancelled is terminal, and what is already running is not resumable", () => {
    expect(isResumable(SUBSCRIPTION_STATUS.CANCELLED)).toBe(false);
    expect(isResumable(SUBSCRIPTION_STATUS.ACTIVE)).toBe(false);
    expect(isResumable(SUBSCRIPTION_STATUS.PAST_DUE)).toBe(false);
  });

  it("pausing and resuming are disjoint, so no status is both", () => {
    for (const status of Object.values(SUBSCRIPTION_STATUS)) {
      expect(isPausable(status) && isResumable(status), `${status} is both pausable and resumable`).toBe(false);
    }
  });
});

describe("the dunning ladder", () => {
  const from = new Date("2026-03-01T09:00:00.000Z");

  it("allows one attempt more than it has rungs", () => {
    expect(MAX_ATTEMPTS_PER_CYCLE).toBe(DUNNING_SCHEDULE_HOURS.length + 1);
  });

  it("schedules each retry at its stated interval from the failure", () => {
    const hours = (d: Date) => (d.getTime() - from.getTime()) / 3_600_000;
    DUNNING_SCHEDULE_HOURS.forEach((rung, i) => {
      expect(hours(nextRetryAfter(i + 1, from)!)).toBe(rung);
    });
  });

  it("returns null once the ladder is spent, which is the signal to give up", () => {
    expect(nextRetryAfter(DUNNING_SCHEDULE_HOURS.length + 1, from)).toBeNull();
    expect(nextRetryAfter(99, from)).toBeNull();
  });

  it("front-loads the schedule", () => {
    expect(DUNNING_SCHEDULE_HOURS[0]).toBeLessThan(DUNNING_SCHEDULE_HOURS[1]);
    expect(DUNNING_SCHEDULE_HOURS.at(-1)).toBeGreaterThan(DUNNING_SCHEDULE_HOURS[0]);
  });

  it("gives up after two retries spanning exactly 48 hours", () => {
    expect(DUNNING_SCHEDULE_HOURS).toHaveLength(2);
    expect(MAX_ATTEMPTS_PER_CYCLE).toBe(3);
    expect(DUNNING_WINDOW_HOURS).toBe(48);
  });

  it("the quoted window is derived from the ladder, not written down beside it", () => {
    expect(DUNNING_WINDOW_HOURS).toBe(DUNNING_SCHEDULE_HOURS.reduce((a, b) => a + b, 0));
  });
});

describe("the cycle key", () => {
  it("is date-only, so every attempt at one cycle computes the same key", () => {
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

describe("every_2_weeks and every_3_weeks", () => {
  it("advances by whole days, so the weekday never drifts", () => {
    const from = new Date("2026-03-10T00:00:00.000Z");
    expect(advanceDueDate(from, "every_2_weeks").toISOString()).toBe("2026-03-24T00:00:00.000Z");
    expect(advanceDueDate(from, "every_3_weeks").toISOString()).toBe("2026-03-31T00:00:00.000Z");
  });

  it("rolls over a month end and a year end", () => {
    expect(advanceDueDate(new Date("2026-01-25T00:00:00.000Z"), "every_2_weeks").toISOString())
      .toBe("2026-02-08T00:00:00.000Z");
    expect(advanceDueDate(new Date("2026-12-20T00:00:00.000Z"), "every_3_weeks").toISOString())
      .toBe("2027-01-10T00:00:00.000Z");
  });

  it("is accepted by the frequency guard", () => {
    for (const f of SUPPORTED_FREQUENCIES) {
      expect(isSupportedFrequency(f), f).toBe(true);
      expect(() => advanceDueDate(new Date("2026-03-10T00:00:00.000Z"), f), f).not.toThrow();
    }
  });

  it("still throws on an interval nobody can advance", () => {
    expect(() => advanceDueDate(new Date(), "every_5_weeks")).toThrow();
  });
});
