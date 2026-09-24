import { daysInMonth, formatYmd, type Ymd } from '@workspace/statement-period';

export const WEEKDAY_INITIALS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'] as const;

export const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const;

export function weekdayIndex(year: number, month: number, day: number): number {
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return (dow + 6) % 7;
}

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

export function shiftMonth(cursor: { year: number; month: number }, delta: number): { year: number; month: number } {
  const zeroBased = cursor.month - 1 + delta;
  return {
    year: cursor.year + Math.floor(zeroBased / 12),
    month: ((zeroBased % 12) + 12) % 12 + 1,
  };
}

export function compareYmd(a: Ymd, b: Ymd): number {
  return formatYmd(a) < formatYmd(b) ? -1 : formatYmd(a) > formatYmd(b) ? 1 : 0;
}

export function isDaySelectable(day: Ymd, min?: Ymd | null, max?: Ymd | null): boolean {
  if (min && compareYmd(day, min) < 0) return false;
  if (max && compareYmd(day, max) > 0) return false;
  return true;
}

export function canGoBack(cursor: { year: number; month: number }, min?: Ymd | null): boolean {
  if (!min) return true;
  const prev = shiftMonth(cursor, -1);
  return compareYmd({ ...prev, day: daysInMonth(prev.year, prev.month) }, min) >= 0;
}

export function canGoForward(cursor: { year: number; month: number }, max?: Ymd | null): boolean {
  if (!max) return true;
  const next = shiftMonth(cursor, 1);
  return compareYmd({ ...next, day: 1 }, max) <= 0;
}

export function monthTitle(cursor: { year: number; month: number }): string {
  return `${MONTH_NAMES[cursor.month - 1]} ${cursor.year}`;
}
