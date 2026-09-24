import { describe, it, expect } from "vitest";

const {
  REQUERY_BASE_MS,
  REQUERY_MAX_MS,
  describeBackoff,
  isRequeryDue,
  requeryBackoffMs,
} = await import("../bills/requeryBackoff");

const MIN = 60_000;

describe("the schedule", () => {
  it("does not delay a row nobody has asked about yet", () => {
    expect(requeryBackoffMs(0)).toBe(0);
  });

  it("doubles from two minutes", () => {
    expect(requeryBackoffMs(1)).toBe(2 * MIN);
    expect(requeryBackoffMs(2)).toBe(4 * MIN);
    expect(requeryBackoffMs(3)).toBe(8 * MIN);
    expect(requeryBackoffMs(4)).toBe(16 * MIN);
    expect(requeryBackoffMs(5)).toBe(32 * MIN);
    expect(requeryBackoffMs(6)).toBe(64 * MIN);
  });

  it("starts soon, because most stuck rows are merely slow", () => {
    expect(requeryBackoffMs(1)).toBeLessThanOrEqual(5 * MIN);
    expect(REQUERY_BASE_MS).toBe(2 * MIN);
  });

  it("caps at six hours instead of growing without limit", () => {
    expect(requeryBackoffMs(20)).toBe(REQUERY_MAX_MS);
    expect(REQUERY_MAX_MS).toBe(6 * 60 * MIN);
  });

  it("never stops asking", () => {
    for (const n of [10, 100, 1000, 100_000]) {
      expect(Number.isFinite(requeryBackoffMs(n))).toBe(true);
      expect(requeryBackoffMs(n)).toBeLessThanOrEqual(REQUERY_MAX_MS);
      expect(requeryBackoffMs(n)).toBeGreaterThan(0);
    }
  });

  it("increases monotonically up to the cap", () => {
    let prev = -1;
    for (let n = 0; n <= 12; n++) {
      const v = requeryBackoffMs(n);
      expect(v).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
  });

  it("does not overflow a huge attempt count into a nonsense interval", () => {
    expect(requeryBackoffMs(5000)).toBe(REQUERY_MAX_MS);
    expect(requeryBackoffMs(Number.MAX_SAFE_INTEGER)).toBe(REQUERY_MAX_MS);
  });

  it("treats junk as no delay rather than throwing or producing NaN", () => {
    for (const bad of [null, undefined, NaN, -1, -999, "" as unknown as number]) {
      expect(requeryBackoffMs(bad as number)).toBe(0);
    }
  });
});

describe("whether a row is due", () => {
  const NOW = Date.parse("2026-09-07T12:00:00.000Z");
  const ago = (ms: number) => new Date(NOW - ms);

  it("is always due when we have never asked", () => {
    expect(isRequeryDue({ lastRequeryAt: null, requeryAttempts: 0 }, NOW)).toBe(true);
    expect(isRequeryDue({ lastRequeryAt: null, requeryAttempts: 99 }, NOW)).toBe(true);
  });

  it("holds back a row asked about a moment ago", () => {
    expect(isRequeryDue({ lastRequeryAt: ago(30_000), requeryAttempts: 1 }, NOW)).toBe(false);
  });

  it("releases it once the interval has passed", () => {
    expect(isRequeryDue({ lastRequeryAt: ago(2 * MIN), requeryAttempts: 1 }, NOW)).toBe(true);
    expect(isRequeryDue({ lastRequeryAt: ago(3 * MIN), requeryAttempts: 2 }, NOW)).toBe(false);
    expect(isRequeryDue({ lastRequeryAt: ago(5 * MIN), requeryAttempts: 2 }, NOW)).toBe(true);
  });

  it("widens the gap as attempts accumulate", () => {
    const twoHours = 120 * MIN;
    expect(isRequeryDue({ lastRequeryAt: ago(twoHours), requeryAttempts: 3 }, NOW)).toBe(true);
    expect(isRequeryDue({ lastRequeryAt: ago(twoHours), requeryAttempts: 40 }, NOW)).toBe(false);
  });

  it("accepts a timestamp as a string, which is what the driver returns", () => {
    expect(isRequeryDue({ lastRequeryAt: "2026-09-07T11:00:00.000Z", requeryAttempts: 1 }, NOW)).toBe(true);
    expect(isRequeryDue({ lastRequeryAt: "2026-09-07T11:59:50.000Z", requeryAttempts: 1 }, NOW)).toBe(false);
  });

  it("treats an unparseable timestamp as never asked, not as a reason to stop", () => {
    expect(isRequeryDue({ lastRequeryAt: "not a date", requeryAttempts: 1 }, NOW)).toBe(true);
  });

  it("treats a missing attempt count as due", () => {
    expect(isRequeryDue({ lastRequeryAt: ago(1000), requeryAttempts: null }, NOW)).toBe(true);
    expect(isRequeryDue({ lastRequeryAt: ago(1000) }, NOW)).toBe(true);
  });
});

describe("the log line", () => {
  it("says how many times and how long, so a skipped row explains itself", () => {
    expect(describeBackoff({ lastRequeryAt: new Date(), requeryAttempts: 3 })).toBe(
      "3 attempt(s), next in 8m",
    );
    expect(describeBackoff({ lastRequeryAt: null, requeryAttempts: 0 })).toBe(
      "0 attempt(s), next in 0m",
    );
  });
});

describe("the escalation deadline is not delayed out of reach", () => {
  it("cannot hold a row back longer than one interval past its SLA", () => {
    expect(REQUERY_MAX_MS).toBeLessThanOrEqual(6 * 60 * MIN);
  });

  it("reaches several attempts before the thirty-minute sandbox deadline", () => {
    let elapsed = 0;
    let attempts = 0;
    while (elapsed < 30 * MIN) {
      attempts += 1;
      elapsed += requeryBackoffMs(attempts);
    }
    expect(attempts).toBeGreaterThanOrEqual(4);
  });
});
