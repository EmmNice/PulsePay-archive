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
    /*
     * The bug this closes. `resumeSubscription` accepted only SUSPENDED, and the mobile toggle's
     * OFF position called CANCEL — so "skip this month" destroyed the subscription and turning the
     * toggle back on was impossible. The customer had to create a new one and pay a fresh first
     * cycle to undo a pause they never meant to be permanent.
     */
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
    // The first attempt is not a retry, so the budget is rungs + 1.
    expect(MAX_ATTEMPTS_PER_CYCLE).toBe(DUNNING_SCHEDULE_HOURS.length + 1);
  });

  it("schedules each retry at its stated interval from the failure", () => {
    /*
     * Iterated rather than written out per rung. The previous version indexed `[0]`…`[3]`
     * literally, so shortening the ladder to the specified two retries broke it as a TYPE error
     * (`no element at index '2'`) rather than as a failed assertion — which is a poor way to find
     * out that a policy change was intentional.
     */
    const hours = (d: Date) => (d.getTime() - from.getTime()) / 3_600_000;
    DUNNING_SCHEDULE_HOURS.forEach((rung, i) => {
      expect(hours(nextRetryAfter(i + 1, from)!)).toBe(rung);
    });
  });

  it("returns null once the ladder is spent, which is the signal to give up", () => {
    // A schedule that never ends is the silent-infinite-retry behaviour this
    // replaced, so the boundary matters more than the individual intervals.
    expect(nextRetryAfter(DUNNING_SCHEDULE_HOURS.length + 1, from)).toBeNull();
    expect(nextRetryAfter(99, from)).toBeNull();
  });

  it("front-loads the schedule", () => {
    // Most failures are a customer who has not topped up yet, so the first retry is close and
    // the interval then widens rather than hammering a wallet that is plainly not going to be
    // funded.
    expect(DUNNING_SCHEDULE_HOURS[0]).toBeLessThan(DUNNING_SCHEDULE_HOURS[1]);
    expect(DUNNING_SCHEDULE_HOURS.at(-1)).toBeGreaterThan(DUNNING_SCHEDULE_HOURS[0]);
  });

  it("gives up after two retries spanning exactly 48 hours", () => {
    /*
     * The specified policy: "a max of 2 retry attempts over 48 hours before auto-pausing the
     * subscription to avoid spamming provider APIs".
     *
     * This was `[6, 24, 48, 72]` — FOUR retries, with the last landing at T+150h. Six and a
     * quarter days is too long to leave a customer's cable subscription indeterminate, and it is
     * six days of failing calls into a provider for a wallet that has been empty since the first
     * attempt.
     *
     * Asserted as the cumulative window, because that is the promise made to the customer; the
     * individual rungs can move as long as the total does not.
     */
    expect(DUNNING_SCHEDULE_HOURS).toHaveLength(2);
    expect(MAX_ATTEMPTS_PER_CYCLE).toBe(3);
    expect(DUNNING_WINDOW_HOURS).toBe(48);
  });

  it("the quoted window is derived from the ladder, not written down beside it", () => {
    // So the sentence in the customer copy cannot drift from the schedule that produces it.
    expect(DUNNING_WINDOW_HOURS).toBe(DUNNING_SCHEDULE_HOURS.reduce((a, b) => a + b, 0));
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

/* ── The intervals between a week and a month ─────────────────────────────────── */

describe("every_2_weeks and every_3_weeks", () => {
  /*
   * Added because the offered set was weekly|monthly and plenty of real bills sit between them.
   * Reported as: "some people may want to set a few days before their current expires, weeks like
   * 2 week 3 week."
   */
  it("advances by whole days, so the weekday never drifts", () => {
    /*
     * Expressed in days rather than as a fraction of a month, deliberately. "Every two weeks" means
     * fourteen days to whoever chose it — 26 charges a year on the same weekday. Half a month would
     * drift the weekday and produce 24, which is a different commitment.
     */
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
    /*
     * The guard and advanceDueDate must agree exactly. An interval advanceDueDate can handle but the
     * guard rejects is unrequestable; one the guard accepts and advanceDueDate cannot handle leaves
     * the row permanently due, which is the defect that re-charged a subscription on every pass.
     */
    for (const f of SUPPORTED_FREQUENCIES) {
      expect(isSupportedFrequency(f), f).toBe(true);
      expect(() => advanceDueDate(new Date("2026-03-10T00:00:00.000Z"), f), f).not.toThrow();
    }
  });

  it("still throws on an interval nobody can advance", () => {
    // Silently returning the date unchanged is what left a row permanently due.
    expect(() => advanceDueDate(new Date(), "every_5_weeks")).toThrow();
  });
});
