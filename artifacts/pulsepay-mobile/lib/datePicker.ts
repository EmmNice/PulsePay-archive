/*
 * Pure date arithmetic for the in-app date picker (components/DatePickerField.tsx).
 *
 * Dates travel as ISO `YYYY-MM-DD` strings — the exact shape the server validates — so the
 * picker can only ever produce a value the server accepts. Calendar dates, not instants: no
 * time zone is involved anywhere, which is what stops a date of birth shifting by a day for a
 * customer whose phone is set to a zone behind UTC.
 */

export const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

export interface CalendarDate {
  year: number;
  /** 1–12 */
  month: number;
  /** 1–31 */
  day: number;
}

const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** A real calendar date from an ISO string, or null. Rejects 2003-02-30 rather than rolling it over. */
export function parseIsoDate(value: string | null | undefined): CalendarDate | null {
  const match = ISO.exec(String(value ?? '').trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

export function toIsoDate({ year, month, day }: CalendarDate): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function compare(a: CalendarDate, b: CalendarDate): number {
  return a.year - b.year || a.month - b.month || a.day - b.day;
}

/**
 * Snap a date into `[min, max]` and onto a real day of its month.
 *
 * Changing the month from 31 January to February must give 28/29 February, not 3 March; and a
 * year change must not leave the selection outside the allowed range.
 */
export function clampDate(date: CalendarDate, min: CalendarDate, max: CalendarDate): CalendarDate {
  const fitted = { ...date, day: Math.min(date.day, daysInMonth(date.year, date.month)) };
  if (compare(fitted, min) < 0) return { ...min };
  if (compare(fitted, max) > 0) return { ...max };
  return fitted;
}

/** Years to offer, newest first — a date of birth is nearer the top than 1906. */
export function yearOptions(min: CalendarDate, max: CalendarDate): number[] {
  const years: number[] = [];
  for (let y = max.year; y >= min.year; y -= 1) years.push(y);
  return years;
}

/** Months selectable in `year` within the bounds. */
export function monthOptions(year: number, min: CalendarDate, max: CalendarDate): number[] {
  const first = year === min.year ? min.month : 1;
  const last = year === max.year ? max.month : 12;
  const months: number[] = [];
  for (let m = first; m <= last; m += 1) months.push(m);
  return months;
}

/** Days selectable in `year`/`month` within the bounds. */
export function dayOptions(year: number, month: number, min: CalendarDate, max: CalendarDate): number[] {
  const first = year === min.year && month === min.month ? min.day : 1;
  const last = year === max.year && month === max.month ? max.day : daysInMonth(year, month);
  const days: number[] = [];
  for (let d = first; d <= last; d += 1) days.push(d);
  return days;
}

/** "2 December 2003". Empty for anything that is not a real date. */
export function formatLongDate(value: string | null | undefined): string {
  const date = parseIsoDate(value);
  if (!date) return '';
  return `${date.day} ${MONTH_NAMES[date.month - 1]} ${date.year}`;
}

/**
 * Where the picker opens when nothing is chosen yet. For a date of birth that is the latest
 * allowed date with the day and month reset to the 1st of January — near where most adults'
 * years are, without pretending to know the customer's birthday.
 */
export function initialPickerDate(
  value: string | null | undefined,
  min: CalendarDate,
  max: CalendarDate,
  fallback?: CalendarDate,
): CalendarDate {
  const chosen = parseIsoDate(value);
  if (chosen) return clampDate(chosen, min, max);
  return clampDate(fallback ?? { year: max.year, month: 1, day: 1 }, min, max);
}
