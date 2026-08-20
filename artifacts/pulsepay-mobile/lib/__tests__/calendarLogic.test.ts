/**
 * The date picker's arithmetic.
 *
 * Worth testing directly because the app has no native date picker: this grid IS the
 * picker, and the ways a hand-built calendar goes wrong — the leading gap, a month
 * that starts on a Sunday, February in a leap year, December rolling the year — are
 * all off-by-one bugs that look fine until a customer taps the wrong day.
 */
import { describe, expect, it } from 'vitest';

import {
  MONTH_NAMES,
  WEEKDAY_INITIALS,
  canGoBack,
  canGoForward,
  compareYmd,
  isDaySelectable,
  monthMatrix,
  monthTitle,
  shiftMonth,
  weekdayIndex,
} from '../calendarLogic';

describe('the weekday a date falls on', () => {
  it('is Monday-indexed', () => {
    // 1 August 2026 is a Saturday: column 5 in a Monday-first week.
    expect(weekdayIndex(2026, 8, 1)).toBe(5);
    // 3 August 2026 is a Monday.
    expect(weekdayIndex(2026, 8, 3)).toBe(0);
    // 2 August 2026 is a Sunday — the last column, not the first.
    expect(weekdayIndex(2026, 8, 2)).toBe(6);
  });

  it('has seven headings, starting Monday and ending Sunday', () => {
    expect(WEEKDAY_INITIALS).toHaveLength(7);
    expect(WEEKDAY_INITIALS[0]).toBe('M');
    expect(WEEKDAY_INITIALS[6]).toBe('S');
  });
});

describe('the month grid', () => {
  it('pads the first week so day 1 lands in the right column', () => {
    const rows = monthMatrix(2026, 8);
    expect(rows[0]).toEqual([null, null, null, null, null, 1, 2]);
  });

  it('starts cleanly when the 1st is a Monday', () => {
    // 1 June 2026 is a Monday: no leading gap at all.
    const rows = monthMatrix(2026, 6);
    expect(rows[0]![0]).toBe(1);
    expect(rows[0]).not.toContain(null);
  });

  it('is always whole rows of seven', () => {
    for (let m = 1; m <= 12; m++) {
      for (const row of monthMatrix(2026, m)) expect(row).toHaveLength(7);
    }
  });

  it('contains every day of the month exactly once', () => {
    const cases: [number, number, number][] = [
      [2026, 1, 31],
      [2026, 2, 28],
      [2028, 2, 29], // leap year
      [2026, 4, 30],
      [2026, 12, 31],
    ];
    for (const [year, month, expected] of cases) {
      const days = monthMatrix(year, month).flat().filter((d) => d !== null);
      expect(days).toHaveLength(expected);
      expect(days).toEqual(Array.from({ length: expected }, (_, i) => i + 1));
    }
  });

  it('pads the trailing gap rather than leaving a short row', () => {
    const rows = monthMatrix(2026, 8);
    const last = rows[rows.length - 1]!;
    expect(last).toHaveLength(7);
    expect(last).toContain(null);
  });
});

describe('moving between months', () => {
  it('steps forward and back', () => {
    expect(shiftMonth({ year: 2026, month: 8 }, 1)).toEqual({ year: 2026, month: 9 });
    expect(shiftMonth({ year: 2026, month: 8 }, -1)).toEqual({ year: 2026, month: 7 });
  });

  it('rolls the year in both directions', () => {
    expect(shiftMonth({ year: 2026, month: 12 }, 1)).toEqual({ year: 2027, month: 1 });
    expect(shiftMonth({ year: 2026, month: 1 }, -1)).toEqual({ year: 2025, month: 12 });
  });

  it('never produces month 0 or 13, however far it jumps', () => {
    for (let delta = -30; delta <= 30; delta++) {
      const r = shiftMonth({ year: 2026, month: 5 }, delta);
      expect(r.month).toBeGreaterThanOrEqual(1);
      expect(r.month).toBeLessThanOrEqual(12);
    }
    expect(shiftMonth({ year: 2026, month: 5 }, -17)).toEqual({ year: 2024, month: 12 });
  });

  it('titles the month the way the customer reads it', () => {
    expect(monthTitle({ year: 2026, month: 8 })).toBe('August 2026');
    expect(MONTH_NAMES).toHaveLength(12);
  });
});

describe('comparing days', () => {
  it('orders by calendar date, not by field', () => {
    expect(compareYmd({ year: 2026, month: 3, day: 15 }, { year: 2026, month: 8, day: 2 })).toBeLessThan(0);
    // The trap: day 15 > day 2, but March is before August.
    expect(compareYmd({ year: 2026, month: 8, day: 2 }, { year: 2026, month: 3, day: 15 })).toBeGreaterThan(0);
    expect(compareYmd({ year: 2026, month: 8, day: 2 }, { year: 2026, month: 8, day: 2 })).toBe(0);
  });

  it('orders across years', () => {
    expect(compareYmd({ year: 2025, month: 12, day: 31 }, { year: 2026, month: 1, day: 1 })).toBeLessThan(0);
  });
});

describe('which days may be tapped', () => {
  const max = { year: 2026, month: 8, day: 20 };

  it('allows the bound itself — the limits are inclusive', () => {
    expect(isDaySelectable(max, null, max)).toBe(true);
  });

  it('refuses days after the maximum', () => {
    expect(isDaySelectable({ year: 2026, month: 8, day: 21 }, null, max)).toBe(false);
  });

  it('refuses days before the minimum', () => {
    const min = { year: 2026, month: 3, day: 15 };
    expect(isDaySelectable({ year: 2026, month: 3, day: 14 }, min, null)).toBe(false);
    expect(isDaySelectable(min, min, null)).toBe(true);
  });

  it('allows anything when there are no bounds', () => {
    expect(isDaySelectable({ year: 1999, month: 1, day: 1 })).toBe(true);
  });
});

describe('the picker arrows', () => {
  const max = { year: 2026, month: 8, day: 20 };

  it('stops going forward past the month holding the maximum', () => {
    expect(canGoForward({ year: 2026, month: 8 }, max)).toBe(false);
    expect(canGoForward({ year: 2026, month: 7 }, max)).toBe(true);
  });

  it('stops going back past the month holding the minimum', () => {
    const min = { year: 2026, month: 3, day: 15 };
    expect(canGoBack({ year: 2026, month: 3 }, min)).toBe(false);
    expect(canGoBack({ year: 2026, month: 4 }, min)).toBe(true);
  });

  it('is free in both directions when unbounded', () => {
    expect(canGoBack({ year: 2026, month: 1 })).toBe(true);
    expect(canGoForward({ year: 2026, month: 12 })).toBe(true);
  });

  it('can still reach the maximum month from the month after it', () => {
    // The arrow that mattered: forward is dead in August, but a customer who somehow
    // lands in September must be able to come back.
    expect(canGoBack({ year: 2026, month: 9 }, { year: 2026, month: 3, day: 1 })).toBe(true);
  });
});
