/**
 * The arithmetic behind the date picker, with no React and no React Native in it.
 *
 * There is no date picker in this app's dependencies. `@react-native-community/
 * datetimepicker` would add a native module — a new prebuild, a new binary, and a
 * screen that cannot be exercised in a unit test — for a calendar grid that is a
 * fortnight of arithmetic. So the grid is built here and rendered by
 * `components/DateField.tsx`, which keeps the part that can be wrong in a file that
 * can be tested.
 *
 * Day and month numbers are 1-based throughout, matching `YYYY-MM-DD` and
 * @workspace/statement-period, so nothing in this file needs to remember an offset.
 */
import { daysInMonth, formatYmd, type Ymd } from '@workspace/statement-period';

/** Monday-first, which is how a Nigerian calendar is printed. */
export const WEEKDAY_INITIALS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'] as const;

export const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const;

/** Which column a date falls in, Monday = 0. */
export function weekdayIndex(year: number, month: number, day: number): number {
  // getUTCDay is Sunday = 0; the calendar starts on Monday.
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return (dow + 6) % 7;
}

/**
 * A month as rows of seven, with `null` in the leading and trailing gaps.
 *
 * Padded rather than flat so the renderer can lay out rows without doing any
 * arithmetic of its own — the gaps are where a grid usually goes wrong.
 */
export function monthMatrix(year: number, month: number): (number | null)[][] {
  const total = daysInMonth(year, month);
  const lead = weekdayIndex(year, month, 1);
  const cells: (number | null)[] = Array(lead).fill(null);
  for (let d = 1; d <= total; d++) cells.push(d);
  while (cells.length % 7 !== 0) cells.push(null);

  const rows: (number | null)[][] = [];
  for (let i = 0; i < cells.length; i += 7) rows.push(cells.slice(i, i + 7));
  return rows;
}

/** The month `delta` months away, rolling the year and never producing month 0 or 13. */
export function shiftMonth(cursor: { year: number; month: number }, delta: number): { year: number; month: number } {
  const zeroBased = cursor.month - 1 + delta;
  return {
    year: cursor.year + Math.floor(zeroBased / 12),
    month: ((zeroBased % 12) + 12) % 12 + 1,
  };
}

/** Negative if a is earlier, positive if later, zero if the same day. */
export function compareYmd(a: Ymd, b: Ymd): number {
  return formatYmd(a) < formatYmd(b) ? -1 : formatYmd(a) > formatYmd(b) ? 1 : 0;
}

/**
 * Whether a day may be tapped.
 *
 * Bounds are inclusive. A day outside them is rendered but not selectable, rather
 * than hidden: a customer looking for 25 August needs to see that it is there and
 * unavailable, not wonder whether they are in the wrong month.
 */
export function isDaySelectable(day: Ymd, min?: Ymd | null, max?: Ymd | null): boolean {
  if (min && compareYmd(day, min) < 0) return false;
  if (max && compareYmd(day, max) > 0) return false;
  return true;
}

/** Whether the picker's back/forward arrows should be live for a given cursor. */
export function canGoBack(cursor: { year: number; month: number }, min?: Ymd | null): boolean {
  if (!min) return true;
  const prev = shiftMonth(cursor, -1);
  // The last day of the previous month is the latest day it could offer.
  return compareYmd({ ...prev, day: daysInMonth(prev.year, prev.month) }, min) >= 0;
}

export function canGoForward(cursor: { year: number; month: number }, max?: Ymd | null): boolean {
  if (!max) return true;
  const next = shiftMonth(cursor, 1);
  return compareYmd({ ...next, day: 1 }, max) <= 0;
}

/** "August 2026" — the picker's heading. */
export function monthTitle(cursor: { year: number; month: number }): string {
  return `${MONTH_NAMES[cursor.month - 1]} ${cursor.year}`;
}
