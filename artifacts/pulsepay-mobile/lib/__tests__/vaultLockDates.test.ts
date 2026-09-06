/**
 * The vault lock periods, and the calendar behind the custom one.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why the arithmetic is here and not in the component
 *
 * The custom picker is drawn rather than native: `@react-native-community/datetimepicker` is a
 * native module, and a native module cannot arrive over the air — the bundle would reference
 * something the installed APK does not contain and the screen would crash. OTA is this app's only
 * delivery channel, so a native dependency would make the feature undeliverable by the mechanism
 * meant to deliver it.
 *
 * Drawing it means owning the month grid, and off-by-one errors in a month grid are invisible in
 * review and obvious to whoever taps the wrong day. So the arithmetic is pure and tested here, and
 * `components/LockDatePicker.tsx` only renders it.
 *
 * ## The one that actually matters
 *
 * `lockDaysUntil` floors both ends to local midnight. Subtracting raw timestamps makes the answer
 * depend on the time of day the picker happens to be open — choosing tomorrow at 09:00 gives 0.6
 * days, which floors to 0, and 0 means Flexible. A customer asking for a one-day lock would have
 * silently got no lock at all.
 */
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

/** A fixed afternoon, so nothing here depends on when the suite runs. */
const NOW = new Date(2026, 8, 5, 14, 30); // 5 September 2026, 14:30 local

describe('the offered periods', () => {
  it('includes the short end the product was missing', () => {
    const offered = LOCK_OPTIONS.map((o) => o.days);
    expect(offered).toEqual([0, 7, 14, 21, 30, 90, 180]);
  });

  it('keeps Flexible as a real choice rather than the absence of one', () => {
    // An unlocked vault still separates savings from spendable balance; it just carries no penalty.
    expect(LOCK_OPTIONS[0]).toMatchObject({ days: 0, short: 'Flexible' });
  });

  it('offers nothing beyond what the server accepts', () => {
    /*
     * Mirrors VAULT_MAX_LOCK_DAYS in api-server/src/vault/policy.ts. The server is authoritative;
     * this exists so a customer is never offered a period that is refused after they pick it.
     */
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
    /*
     * THE bug this prevents. At 14:30, tomorrow is 9.5 hours away — 0.4 of a day. A timestamp
     * subtraction floors that to 0, and 0 is Flexible: the customer's one-day commitment silently
     * becomes no commitment.
     */
    const tomorrow = new Date(2026, 8, 6);
    expect(lockDaysUntil(tomorrow, NOW)).toBe(1);
    // And the same answer just before midnight, which is when the naive version is most wrong.
    expect(lockDaysUntil(tomorrow, new Date(2026, 8, 5, 23, 59))).toBe(1);
  });

  it('counts across a month boundary', () => {
    // 5 September to 5 October 2026 is 30 days.
    expect(lockDaysUntil(new Date(2026, 9, 5), NOW)).toBe(30);
  });

  it('counts across a leap day', () => {
    // 28 February to 1 March 2028 is 2 days: 2028 is a leap year.
    expect(lockDaysUntil(new Date(2028, 2, 1), new Date(2028, 1, 28, 8, 0))).toBe(2);
  });

  it('returns 0 for today and for the past, rather than a negative period', () => {
    expect(lockDaysUntil(new Date(2026, 8, 5, 23, 0), NOW)).toBe(0);
    expect(lockDaysUntil(new Date(2026, 8, 5, 1, 0), NOW)).toBe(0);
    expect(lockDaysUntil(new Date(2026, 7, 1), NOW)).toBe(0);
  });

  it('survives a daylight-saving-style short day without losing one', () => {
    /*
     * Nigeria has no DST, but a customer's device can be set to a zone that does, and `Math.round`
     * rather than `Math.floor` is what keeps a 23-hour day from reading as 0.96 and flooring away.
     */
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
    /*
     * `min` and `max` are built at local midnight, but a caller could pass a `Date` carrying a
     * time. A raw `>=` would then reject the whole morning of the first allowed day.
     */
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
      [2028, 1], // February in a leap year
      [2026, 10],
    ] as const) {
      const weeks = monthGrid(year, month);
      for (const week of weeks) expect(week, `${year}-${month}`).toHaveLength(7);
    }
  });

  it('pads the first row to the correct weekday', () => {
    // 1 September 2026 is a Tuesday, so two leading blanks (Sunday, Monday).
    const first = monthGrid(2026, 8)[0];
    expect(first[0]).toBeNull();
    expect(first[1]).toBeNull();
    expect(first[2]?.getDate()).toBe(1);
    expect(new Date(2026, 8, 1).getDay()).toBe(2);
  });

  it('contains every day of the month exactly once, and no day of another', () => {
    for (const [year, month, expected] of [
      [2026, 8, 30], // September
      [2026, 0, 31], // January
      [2028, 1, 29], // February, leap
      [2026, 1, 28], // February, common
    ] as const) {
      const dates = monthGrid(year, month).flat().filter(Boolean) as Date[];
      expect(dates, `${year}-${month}`).toHaveLength(expected);
      expect(new Set(dates.map((d) => d.getDate())).size).toBe(expected);
      for (const d of dates) expect(d.getMonth(), `${year}-${month}`).toBe(month);
    }
  });

  it('starts a month that begins on Sunday with no padding at all', () => {
    // 1 November 2026 is a Sunday.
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
    expect(monthHasSelectableDay(2026, 8, min, max)).toBe(true); // this month
    expect(monthHasSelectableDay(2026, 9, min, max)).toBe(true); // next
    expect(monthHasSelectableDay(2027, 7, min, max)).toBe(true); // inside the year
  });

  it('refuses the months that contain none', () => {
    /*
     * Without this the customer can page to March 2031 and find a grid where nothing responds,
     * with no indication that they have gone past the end.
     */
    expect(monthHasSelectableDay(2026, 7, min, max)).toBe(false); // wholly past
    expect(monthHasSelectableDay(2031, 2, min, max)).toBe(false); // wholly future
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
    /*
     * Loose assertions on purpose: the exact punctuation is the locale's business. What must hold
     * is that the day, the month name and the year are all present — a date missing the year is
     * ambiguous at the far end of a 365-day window.
     */
    const shown = formatLockDate(new Date(2026, 11, 4));
    expect(shown).toMatch(/4/);
    expect(shown).toMatch(/December/i);
    expect(shown).toMatch(/2026/);

    const heading = monthTitle(2026, 11);
    expect(heading).toMatch(/December/i);
    expect(heading).toMatch(/2026/);
  });

  it('agrees with itself: a chosen date restates as the period sent to the API', () => {
    /*
     * The picker hands the screen both values so neither is recomputed. This is the invariant that
     * makes that safe — the date shown and the `lockDays` posted describe the same day.
     */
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
