/**
 * Calendar-month windows for the money analytics.
 *
 * ## The two bugs these helpers exist to fix
 *
 * **The month reset an hour late.** Every date boundary in `/api/money/summary`, `/trends`
 * and `/insights` was `new Date(now.getFullYear(), now.getMonth(), 1)` — a LOCAL-timezone
 * constructor. On a UTC host, which is the default for a container, that is `00:00 UTC on the
 * 1st` = **01:00 WAT**. So money a Lagos customer spent between midnight and 1am on the 1st
 * landed in the previous month's totals, and for that hour the month LABEL could name the
 * wrong month. Nigeria is permanently UTC+1, so the boundary is knowable exactly.
 *
 * **The window shape was wrong for SQL.** `lagosMonthRange` ends at 23:59:59.999, which is
 * right for a statement document — export Jan–Jun and Jul–Dec, add them, get the year — and
 * wrong for a predicate, because it drops any row written in the final millisecond. The
 * obvious repair, `<= nextMonthStart`, then counts the first instant of the next month twice.
 * Half-open `[from, until)` has neither failure.
 */
import { describe, it, expect } from "vitest";
import {
  clampMonth,
  compareMonths,
  currentLagosMonth,
  formatMonthKey,
  isFutureMonth,
  lagosMonthRange,
  lagosMonthWindow,
  lagosYmd,
  parseMonthKey,
  shiftMonth,
} from "@workspace/statement-period";

describe("the window starts at Lagos midnight, not UTC midnight", () => {
  it("begins at 23:00 UTC on the last day of the previous month", () => {
    /*
     * THE assertion. Lagos is UTC+1, so 00:00 on 1 September in Lagos is 23:00 UTC on
     * 31 August. A `new Date(2026, 8, 1)` on a UTC host would have produced 00:00 UTC —
     * one hour late, which is the hour of spending that landed in the wrong month.
     */
    const w = lagosMonthWindow(2026, 9);
    expect(w.from.toISOString()).toBe("2026-08-31T23:00:00.000Z");
  });

  it("ends exclusively at the next month's Lagos midnight", () => {
    const w = lagosMonthWindow(2026, 9);
    expect(w.until.toISOString()).toBe("2026-09-30T23:00:00.000Z");
  });

  it("puts 00:30 WAT on the 1st in the NEW month", () => {
    /*
     * The customer-visible bug, stated directly. 00:30 WAT on 1 September is 23:30 UTC on
     * 31 August — which a UTC-based boundary reads as August.
     */
    const halfPastMidnightLagos = new Date("2026-08-31T23:30:00.000Z");
    const september = lagosMonthWindow(2026, 9);
    expect(halfPastMidnightLagos >= september.from).toBe(true);
    expect(halfPastMidnightLagos < september.until).toBe(true);

    const august = lagosMonthWindow(2026, 8);
    expect(halfPastMidnightLagos < august.until).toBe(false);
  });

  it("agrees with lagosParts about which month an instant is in", () => {
    // The two must not disagree, or a row can be labelled one month and counted in another.
    expect(lagosYmd(lagosMonthWindow(2026, 9).from)).toBe("2026-09-01");
  });
});

describe("the window is half-open, so nothing is dropped or double-counted", () => {
  it("includes the final millisecond of the month, which the statement range excludes", () => {
    /*
     * `lagosMonthRange.to` is 23:59:59.999. A row at .999 exactly is included by `<=`, but a
     * row written in the same millisecond as the next month's midnight is not — and with
     * `< until` it lands correctly in the next month rather than nowhere.
     */
    const closed = lagosMonthRange(2026, 9);
    const halfOpen = lagosMonthWindow(2026, 9);
    expect(halfOpen.until.getTime()).toBe(closed.to.getTime() + 1);
  });

  it("hands consecutive months a boundary instant exactly once", () => {
    const boundary = lagosMonthWindow(2026, 10).from;
    const september = lagosMonthWindow(2026, 9);
    const october = lagosMonthWindow(2026, 10);

    const inSeptember = boundary >= september.from && boundary < september.until;
    const inOctober = boundary >= october.from && boundary < october.until;
    expect([inSeptember, inOctober]).toEqual([false, true]);
  });

  it("tiles the year with no gaps", () => {
    for (let m = 1; m < 12; m++) {
      expect(lagosMonthWindow(2026, m).until.getTime()).toBe(lagosMonthWindow(2026, m + 1).from.getTime());
    }
  });
});

describe("month lengths and rollovers", () => {
  it("handles a 28-day February", () => {
    const w = lagosMonthWindow(2026, 2);
    expect(lagosYmd(w.from)).toBe("2026-02-01");
    expect(w.until.toISOString()).toBe("2026-02-28T23:00:00.000Z");
  });

  it("handles a leap February", () => {
    expect(lagosMonthWindow(2024, 2).until.toISOString()).toBe("2024-02-29T23:00:00.000Z");
  });

  it("rolls December into January of the next year", () => {
    const w = lagosMonthWindow(2026, 12);
    expect(w.until.toISOString()).toBe("2026-12-31T23:00:00.000Z");
    expect(lagosYmd(w.until)).toBe("2027-01-01");
  });
});

describe("shifting months", () => {
  it("steps backwards and forwards", () => {
    expect(shiftMonth({ year: 2026, month: 9 }, -1)).toEqual({ year: 2026, month: 8 });
    expect(shiftMonth({ year: 2026, month: 9 }, 1)).toEqual({ year: 2026, month: 10 });
  });

  it("rolls the year in both directions", () => {
    expect(shiftMonth({ year: 2026, month: 1 }, -1)).toEqual({ year: 2025, month: 12 });
    expect(shiftMonth({ year: 2026, month: 12 }, 1)).toEqual({ year: 2027, month: 1 });
  });

  it("never skips a short month", () => {
    /*
     * The classic bug this avoids: `date.setMonth(date.getMonth() - 1)` on 31 March gives
     * 3 March, because 31 February does not exist — so "previous month" skips February
     * entirely. There is no day component here to overflow.
     */
    expect(shiftMonth({ year: 2026, month: 3 }, -1)).toEqual({ year: 2026, month: 2 });
    expect(shiftMonth({ year: 2026, month: 5 }, -1)).toEqual({ year: 2026, month: 4 });
  });

  it("handles multi-year jumps", () => {
    expect(shiftMonth({ year: 2026, month: 9 }, -24)).toEqual({ year: 2024, month: 9 });
    expect(shiftMonth({ year: 2026, month: 9 }, 15)).toEqual({ year: 2027, month: 12 });
  });
});

describe("the wire format", () => {
  it("round-trips", () => {
    const key = { year: 2026, month: 9 };
    expect(formatMonthKey(key)).toBe("2026-09");
    expect(parseMonthKey("2026-09")).toEqual(key);
  });

  it("zero-pads single-digit months", () => {
    expect(formatMonthKey({ year: 2026, month: 1 })).toBe("2026-01");
  });

  it.each(['', '2026', '2026-9', '2026-13', '2026-00', 'sept', '2026-09-01', null, undefined, 42, {}])(
    'refuses %o',
    (input) => {
      /*
       * Strict, because a loose parse turns a typo into a window over a month that does not
       * exist — and the caller would then report totals for it. Null means "fall back to the
       * current month", never "show everything": an unbounded total is the bug being removed.
       */
      expect(parseMonthKey(input as unknown)).toBeNull();
    },
  );

  it("refuses an implausible year", () => {
    expect(parseMonthKey("1999-09")).toBeNull();
    expect(parseMonthKey("9999-09")).toBeNull();
  });

  it("tolerates surrounding whitespace", () => {
    expect(parseMonthKey("  2026-09 ")).toEqual({ year: 2026, month: 9 });
  });
});

describe("the present, and refusing the future", () => {
  const NOW = new Date("2026-09-05T12:00:00.000Z");

  it("reads the current month in Lagos", () => {
    expect(currentLagosMonth(NOW)).toEqual({ year: 2026, month: 9 });
  });

  it("reads it correctly in the hour after Lagos midnight on the 1st", () => {
    // 00:30 WAT on 1 September. A UTC reading of this instant says August.
    expect(currentLagosMonth(new Date("2026-08-31T23:30:00.000Z"))).toEqual({
      year: 2026,
      month: 9,
    });
  });

  it("knows a future month when it sees one", () => {
    expect(isFutureMonth({ year: 2026, month: 10 }, NOW)).toBe(true);
    expect(isFutureMonth({ year: 2027, month: 1 }, NOW)).toBe(true);
  });

  it("does not call the current or a past month future", () => {
    expect(isFutureMonth({ year: 2026, month: 9 }, NOW)).toBe(false);
    expect(isFutureMonth({ year: 2026, month: 8 }, NOW)).toBe(false);
    expect(isFutureMonth({ year: 2020, month: 1 }, NOW)).toBe(false);
  });

  it("clamps the future to the present, and leaves the past alone", () => {
    /*
     * A future month is not an error to report — it is a window with no transactions, which
     * would render as a confident ₦0.00 for a month that has not happened.
     *
     * There is deliberately no LOWER clamp: an account opened this year has no transactions
     * in 2021, and "no transactions in March 2021" is a true answer the screen can state.
     */
    expect(clampMonth({ year: 2027, month: 3 }, NOW)).toEqual({ year: 2026, month: 9 });
    expect(clampMonth({ year: 2026, month: 9 }, NOW)).toEqual({ year: 2026, month: 9 });
    expect(clampMonth({ year: 2021, month: 3 }, NOW)).toEqual({ year: 2021, month: 3 });
  });

  it("orders months", () => {
    expect(compareMonths({ year: 2026, month: 8 }, { year: 2026, month: 9 })).toBeLessThan(0);
    expect(compareMonths({ year: 2027, month: 1 }, { year: 2026, month: 12 })).toBeGreaterThan(0);
    expect(compareMonths({ year: 2026, month: 9 }, { year: 2026, month: 9 })).toBe(0);
  });
});

describe("the label", () => {
  it("is what a customer calls the month", () => {
    expect(lagosMonthWindow(2026, 9).label).toBe("September 2026");
    expect(lagosMonthWindow(2026, 1).label).toBe("January 2026");
    expect(lagosMonthWindow(2026, 12).label).toBe("December 2026");
  });
});
