import { describe, expect, it } from 'vitest';

import {
  LOCK_OPTIONS,
  VAULT_MAX_LOCK_DAYS,
  WEEKDAY_INITIALS,
  formatLockDate,
  isSameDay,
  isSelectableLockDate,
  lockDaysUntil,
  lockUnlockDate,
  maxLockDate,
  minLockDate,
  monthGrid,
  monthHasSelectableDay,
  monthTitle,
} from '../vaultLogic';

const NOW = new Date(2026, 8, 5, 14, 30);

describe('the offered periods', () => {
  it('includes the short end the product was missing', () => {
    const offered = LOCK_OPTIONS.map((o) => o.days);
    expect(offered).toEqual([0, 7, 14, 21, 30, 90, 180]);
  });

  it('keeps Flexible as a real choice rather than the absence of one', () => {
    expect(LOCK_OPTIONS[0]).toMatchObject({ days: 0, short: 'Flexible' });
  });

  it('offers nothing beyond what the server accepts', () => {
    for (const opt of LOCK_OPTIONS) {
      expect(opt.days, opt.short).toBeLessThanOrEqual(VAULT_MAX_LOCK_DAYS);
    }
  });

  it('has a distinct, non-empty label for every option', () => {
    const shorts = LOCK_OPTIONS.map((o) => o.short);
    expect(new Set(shorts).size).toBe(shorts.length);
    for (const o of LOCK_OPTIONS) expect(o.label.length, o.short).toBeGreaterThan(0);
  });
});

describe('lockDaysUntil counts whole days, not elapsed time', () => {
  it('calls tomorrow one day, whatever the time of day now is', () => {
    const tomorrow = new Date(2026, 8, 6);
    expect(lockDaysUntil(tomorrow, NOW)).toBe(1);
    expect(lockDaysUntil(tomorrow, new Date(2026, 8, 5, 23, 59))).toBe(1);
  });

  it('counts across a month boundary', () => {
    expect(lockDaysUntil(new Date(2026, 9, 5), NOW)).toBe(30);
  });

  it('counts across a leap day', () => {
    expect(lockDaysUntil(new Date(2028, 2, 1), new Date(2028, 1, 28, 8, 0))).toBe(2);
  });

  it('returns 0 for today and for the past, rather than a negative period', () => {
    expect(lockDaysUntil(new Date(2026, 8, 5, 23, 0), NOW)).toBe(0);
    expect(lockDaysUntil(new Date(2026, 8, 5, 1, 0), NOW)).toBe(0);
    expect(lockDaysUntil(new Date(2026, 7, 1), NOW)).toBe(0);
  });

  it('survives a daylight-saving-style short day without losing one', () => {
    expect(lockDaysUntil(new Date(2026, 2, 30), new Date(2026, 2, 29, 12, 0))).toBe(1);
  });
});

describe('the selectable window', () => {
  it('starts tomorrow, because a lock expiring today is not a lock', () => {
    const min = minLockDate(NOW);
    expect(lockDaysUntil(min, NOW)).toBe(1);
    expect(isSelectableLockDate(new Date(2026, 8, 5), min, maxLockDate(NOW))).toBe(false);
  });

  it('ends at the server ceiling', () => {
    const max = maxLockDate(NOW);
    expect(lockDaysUntil(max, NOW)).toBe(VAULT_MAX_LOCK_DAYS);
  });

  it('includes both ends', () => {
    const [min, max] = [minLockDate(NOW), maxLockDate(NOW)];
    expect(isSelectableLockDate(min, min, max)).toBe(true);
    expect(isSelectableLockDate(max, min, max)).toBe(true);
  });

  it('excludes the day after the ceiling', () => {
    const [min, max] = [minLockDate(NOW), maxLockDate(NOW)];
    const past = new Date(max.getFullYear(), max.getMonth(), max.getDate() + 1);
    expect(isSelectableLockDate(past, min, max)).toBe(false);
  });

  it('compares days, so a mid-afternoon `min` does not disqualify its own day', () => {
    const min = new Date(2026, 8, 6, 17, 45);
    const max = new Date(2026, 8, 20, 3, 15);
    expect(isSelectableLockDate(new Date(2026, 8, 6), min, max)).toBe(true);
    expect(isSelectableLockDate(new Date(2026, 8, 20), min, max)).toBe(true);
  });

  it('rejects a null day, so empty grid cells are never selectable', () => {
    expect(isSelectableLockDate(null, minLockDate(NOW), maxLockDate(NOW))).toBe(false);
  });
});

describe('the month grid', () => {
  it('is whole weeks, so every column stays under its weekday heading', () => {
    for (const [year, month] of [
      [2026, 8],
      [2026, 1],
      [2028, 1],
      [2026, 10],
    ] as const) {
      const weeks = monthGrid(year, month);
      for (const week of weeks) expect(week, `${year}-${month}`).toHaveLength(7);
    }
  });

  it('pads the first row to the correct weekday', () => {
    const first = monthGrid(2026, 8)[0];
    expect(first[0]).toBeNull();
    expect(first[1]).toBeNull();
    expect(first[2]?.getDate()).toBe(1);
    expect(new Date(2026, 8, 1).getDay()).toBe(2);
  });

  it('contains every day of the month exactly once, and no day of another', () => {
    for (const [year, month, expected] of [
      [2026, 8, 30],
      [2026, 0, 31],
      [2028, 1, 29],
      [2026, 1, 28],
    ] as const) {
      const dates = monthGrid(year, month).flat().filter(Boolean) as Date[];
      expect(dates, `${year}-${month}`).toHaveLength(expected);
      expect(new Set(dates.map((d) => d.getDate())).size).toBe(expected);
      for (const d of dates) expect(d.getMonth(), `${year}-${month}`).toBe(month);
    }
  });

  it('starts a month that begins on Sunday with no padding at all', () => {
    expect(new Date(2026, 10, 1).getDay()).toBe(0);
    expect(monthGrid(2026, 10)[0][0]?.getDate()).toBe(1);
  });

  it('has one heading per column', () => {
    expect(WEEKDAY_INITIALS).toHaveLength(7);
  });
});

describe('month navigation stops where the window does', () => {
  const [min, max] = [minLockDate(NOW), maxLockDate(NOW)];

  it('allows the months that contain a selectable day', () => {
    expect(monthHasSelectableDay(2026, 8, min, max)).toBe(true);
    expect(monthHasSelectableDay(2026, 9, min, max)).toBe(true);
    expect(monthHasSelectableDay(2027, 7, min, max)).toBe(true);
  });

  it('refuses the months that contain none', () => {
    expect(monthHasSelectableDay(2026, 7, min, max)).toBe(false);
    expect(monthHasSelectableDay(2031, 2, min, max)).toBe(false);
  });
});

describe('what the customer is shown', () => {
  it('turns a period into the date it expires', () => {
    expect(lockUnlockDate(30, NOW)).toEqual(new Date(2026, 9, 5));
    expect(lockUnlockDate(7, NOW)).toEqual(new Date(2026, 8, 12));
  });

  it('has no expiry date for a flexible vault', () => {
    expect(lockUnlockDate(0, NOW)).toBeNull();
    expect(lockUnlockDate(-5, NOW)).toBeNull();
    expect(lockUnlockDate(NaN, NOW)).toBeNull();
  });

  it('names the month and the day in a form a person reads', () => {
    const shown = formatLockDate(new Date(2026, 11, 4));
    expect(shown).toBe('4 Dec 2026');

    const heading = monthTitle(2026, 11);
    expect(heading).toMatch(/December/i);
    expect(heading).toMatch(/2026/);
  });

  it('agrees with itself: a chosen date restates as the period sent to the API', () => {
    for (const days of [1, 7, 45, 200, VAULT_MAX_LOCK_DAYS]) {
      const date = lockUnlockDate(days, NOW)!;
      expect(lockDaysUntil(date, NOW), String(days)).toBe(days);
    }
  });
});

describe('isSameDay', () => {
  it('ignores the time of day', () => {
    expect(isSameDay(new Date(2026, 8, 5, 1, 0), new Date(2026, 8, 5, 23, 59))).toBe(true);
  });

  it('is false across a boundary and for absent dates', () => {
    expect(isSameDay(new Date(2026, 8, 5), new Date(2026, 8, 6))).toBe(false);
    expect(isSameDay(new Date(2026, 8, 5), new Date(2025, 8, 5))).toBe(false);
    expect(isSameDay(null, new Date(2026, 8, 5))).toBe(false);
    expect(isSameDay(null, null)).toBe(false);
  });
});
