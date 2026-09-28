// Business days in Nigeria, against UTC instants.
//
// ## What this is defending
//
// Every timestamp in this system is stored as a UTC instant and that does not change. What changed is
// which clock decides where one *business day* ends and the next begins. Anchored at 23:59 UTC, the
// nightly close cut the Nigerian day at 00:59 WAT the following morning — so the report an operator
// opened for Monday actually covered Monday 01:00 to Tuesday 01:00, and the first hour of every day was
// counted against the day before it.
//
// The anchors used to come from `Date.prototype.setHours`, which means "whatever timezone this process
// happens to be in". That made the intent invisible in the code and dependent on the host. The timezone
// is now explicit and required.
//
// The tests that matter most are the ones either side of midnight, in both directions, because that is
// the only place a UTC day and a Lagos day disagree — and it is a one-hour window that a test anchored
// at noon would never notice.

import { describe, it, expect } from "vitest";
import {
  BUSINESS_TIMEZONE,
  lastZonedOccurrence,
  zoneOffsetMs,
  zonedDayBounds,
  zonedDayString,
  zonedParts,
  zonedTimeToUtc,
} from "../businessDay";

const LAGOS = BUSINESS_TIMEZONE;
const HOUR = 60 * 60_000;

describe("the business timezone is Nigeria, stated explicitly", () => {
  it("is Africa/Lagos", () => {
    expect(BUSINESS_TIMEZONE).toBe("Africa/Lagos");
  });

  it("is UTC+1, and says so from the zone database rather than a hardcoded offset", () => {
    // Checked in January and July: Nigeria has never observed daylight saving, so both are +1. If this
    // ever changes, the arithmetic below follows the zone database rather than needing to be found.
    expect(zoneOffsetMs(new Date("2026-01-15T12:00:00Z"), LAGOS)).toBe(HOUR);
    expect(zoneOffsetMs(new Date("2026-07-15T12:00:00Z"), LAGOS)).toBe(HOUR);
  });
});

describe("which business day an instant belongs to", () => {
  it("reads the Lagos wall clock, not the UTC one", () => {
    const instant = new Date("2026-09-27T23:30:00Z");
    expect(zonedParts(instant, LAGOS)).toMatchObject({ year: 2026, month: 9, day: 28, hour: 0, minute: 30 });
  });

  it("puts a late-evening UTC instant on the NEXT Nigerian day", () => {
    // 23:30 UTC on the 27th is 00:30 on the 28th in Lagos. Under the old UTC-anchored close this
    // transaction was reported as the 27th's; to a Nigerian customer it happened on the 28th.
    expect(zonedDayString(new Date("2026-09-27T23:30:00Z"), LAGOS)).toBe("2026-09-28");
    expect(zonedDayString(new Date("2026-09-27T23:30:00Z"), "UTC")).toBe("2026-09-27");
  });

  it("handles both sides of the Lagos midnight boundary", () => {
    expect(zonedDayString(new Date("2026-09-27T22:59:59.999Z"), LAGOS)).toBe("2026-09-27");
    expect(zonedDayString(new Date("2026-09-27T23:00:00.000Z"), LAGOS)).toBe("2026-09-28");
  });

  it("handles midnight UTC, which is already 01:00 the same Nigerian day", () => {
    expect(zonedDayString(new Date("2026-09-28T00:00:00Z"), LAGOS)).toBe("2026-09-28");
  });

  it("rolls the month and the year at Lagos midnight, not UTC midnight", () => {
    expect(zonedDayString(new Date("2026-09-30T23:00:00Z"), LAGOS)).toBe("2026-10-01");
    expect(zonedDayString(new Date("2026-12-31T23:00:00Z"), LAGOS)).toBe("2027-01-01");
    expect(zonedDayString(new Date("2026-12-31T22:59:59Z"), LAGOS)).toBe("2026-12-31");
  });
});

describe("the UTC window for a Nigerian day", () => {
  it("runs 23:00 the previous UTC date to 22:59:59.999 on the date itself", () => {
    const { start, end } = zonedDayBounds(new Date("2026-09-28T12:00:00Z"), LAGOS);
    expect(start.toISOString()).toBe("2026-09-27T23:00:00.000Z");
    expect(end.toISOString()).toBe("2026-09-28T22:59:59.999Z");
  });

  it("is exactly one day long, to the millisecond", () => {
    const { start, end } = zonedDayBounds(new Date("2026-09-28T12:00:00Z"), LAGOS);
    expect(end.getTime() - start.getTime()).toBe(24 * HOUR - 1);
  });

  it("is the same window from any instant within the day, including its edges", () => {
    const expected = { start: "2026-09-27T23:00:00.000Z", end: "2026-09-28T22:59:59.999Z" };
    for (const at of [
      "2026-09-27T23:00:00.000Z",
      "2026-09-28T00:00:00.000Z",
      "2026-09-28T12:00:00.000Z",
      "2026-09-28T22:59:59.999Z",
    ]) {
      const { start, end } = zonedDayBounds(new Date(at), LAGOS);
      expect({ start: start.toISOString(), end: end.toISOString() }, `from ${at}`).toEqual(expected);
    }
  });

  it("does not overlap or leave a gap between consecutive days", () => {
    const first = zonedDayBounds(new Date("2026-09-28T12:00:00Z"), LAGOS);
    const second = zonedDayBounds(new Date("2026-09-29T12:00:00Z"), LAGOS);
    expect(second.start.getTime() - first.end.getTime()).toBe(1);
  });
});

describe("resolving a Nigerian wall-clock time to a UTC instant", () => {
  it("maps 23:59 WAT to 22:59 UTC the same date", () => {
    const at = zonedTimeToUtc({ year: 2026, month: 9, day: 28, hour: 23, minute: 59, second: 0 }, LAGOS);
    expect(at.toISOString()).toBe("2026-09-28T22:59:00.000Z");
  });

  it("maps 02:00 WAT to 01:00 UTC the same date", () => {
    const at = zonedTimeToUtc({ year: 2026, month: 9, day: 28, hour: 2, minute: 0, second: 0 }, LAGOS);
    expect(at.toISOString()).toBe("2026-09-28T01:00:00.000Z");
  });

  it("maps Lagos midnight to 23:00 UTC the previous date", () => {
    const at = zonedTimeToUtc({ year: 2026, month: 9, day: 28, hour: 0, minute: 0, second: 0 }, LAGOS);
    expect(at.toISOString()).toBe("2026-09-27T23:00:00.000Z");
  });

  it("round-trips any wall-clock time back to itself", () => {
    for (const hour of [0, 1, 2, 12, 22, 23]) {
      const parts = { year: 2026, month: 9, day: 28, hour, minute: 59, second: 0 };
      const instant = zonedTimeToUtc(parts, LAGOS);
      expect(zonedParts(instant, LAGOS), `hour ${hour}`).toMatchObject(parts);
    }
  });
});

describe("the most recent occurrence of a daily anchor", () => {
  const close = { hour: 23, minute: 59 };

  it("is today's anchor the moment it arrives", () => {
    // 22:59 UTC is 23:59 WAT.
    const now = new Date("2026-09-28T22:59:00Z");
    expect(lastZonedOccurrence(close, now, LAGOS).toISOString()).toBe("2026-09-28T22:59:00.000Z");
  });

  it("is yesterday's anchor a minute before today's", () => {
    const now = new Date("2026-09-28T22:58:00Z");
    expect(lastZonedOccurrence(close, now, LAGOS).toISOString()).toBe("2026-09-27T22:59:00.000Z");
  });

  it("after Nigerian midnight, still points at the day that just ended", () => {
    // 00:30 WAT on the 29th. The close that is owed is the 28th's, and this is the case that used to
    // produce a report dated the 29th containing thirty minutes of data.
    const now = new Date("2026-09-28T23:30:00Z");
    const anchor = lastZonedOccurrence(close, now, LAGOS);
    expect(anchor.toISOString()).toBe("2026-09-28T22:59:00.000Z");
    expect(zonedDayString(anchor, LAGOS)).toBe("2026-09-28");
  });

  it("never returns a moment in the future, at any hour of the day", () => {
    for (let h = 0; h < 24; h += 1) {
      const now = new Date(Date.UTC(2026, 8, 28, h, 30, 0));
      for (const anchor of [{ hour: 2 }, close]) {
        const got = lastZonedOccurrence(anchor, now, LAGOS);
        expect(got.getTime(), `anchor ${anchor.hour} at ${now.toISOString()}`).toBeLessThanOrEqual(
          now.getTime(),
        );
        // ...and never more than a day in the past, or a day would have been skipped.
        expect(now.getTime() - got.getTime()).toBeLessThan(24 * HOUR);
      }
    }
  });

  it("moves forward exactly 24h across consecutive Nigerian days", () => {
    const a = lastZonedOccurrence(close, new Date("2026-09-28T22:59:30Z"), LAGOS);
    const b = lastZonedOccurrence(close, new Date("2026-09-29T22:59:30Z"), LAGOS);
    expect(b.getTime() - a.getTime()).toBe(24 * HOUR);
  });
});

describe("the arithmetic is general, not a hardcoded +1", () => {
  // Lagos has no daylight saving, so these are the only cases that prove the offset is being read per
  // instant rather than assumed. A zone that shifts is where a naive implementation quietly breaks.
  it("tracks a zone across a daylight saving transition", () => {
    // London: BST (+1) in July, GMT (+0) in January.
    expect(zoneOffsetMs(new Date("2026-07-15T12:00:00Z"), "Europe/London")).toBe(HOUR);
    expect(zoneOffsetMs(new Date("2026-01-15T12:00:00Z"), "Europe/London")).toBe(0);
  });

  it("gives a correct day boundary either side of a spring-forward", () => {
    // 2026-03-29 is when UK clocks go forward; that London day is 23 hours long.
    const { start, end } = zonedDayBounds(new Date("2026-03-29T12:00:00Z"), "Europe/London");
    expect(start.toISOString()).toBe("2026-03-29T00:00:00.000Z");
    expect(end.toISOString()).toBe("2026-03-29T22:59:59.999Z");
    expect(end.getTime() - start.getTime()).toBe(23 * HOUR - 1);
  });

  it("gives a correct day boundary either side of a fall-back", () => {
    // 2026-10-25: clocks go back, so that London day is 25 hours long.
    const { start, end } = zonedDayBounds(new Date("2026-10-25T12:00:00Z"), "Europe/London");
    expect(end.getTime() - start.getTime()).toBe(25 * HOUR - 1);
  });

  it("handles a zone west of Greenwich, where the day starts on the same UTC date", () => {
    expect(zonedDayString(new Date("2026-09-28T03:00:00Z"), "America/New_York")).toBe("2026-09-27");
  });
});
