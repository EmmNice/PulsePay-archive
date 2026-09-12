const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

const LAGOS_DATE_PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Africa/Lagos',
  day: 'numeric',
  month: 'numeric',
  year: 'numeric',
});

/**
 * A Vault name as customers see it.
 *
 * This is deliberately display-only: historical database values are left untouched, while every
 * API-normalised Vault gets the same trimmed, word-capitalised label. Lowercasing the remainder of
 * each word also covers pasted or previously stored all-caps names instead of relying on keyboard
 * auto-capitalisation.
 */
export function formatVaultDisplayName(value: string): string {
  return value
    .trim()
    .split(/\s+/u)
    .filter(Boolean)
    .map((word) => {
      const [first = '', ...rest] = Array.from(word);
      return `${first.toLocaleUpperCase('en-NG')}${rest.join('').toLocaleLowerCase('en-NG')}`;
    })
    .join(' ');
}

function validCalendarDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function readableDate(year: number, month: number, day: number): string {
  return validCalendarDate(year, month, day) ? `${day} ${SHORT_MONTHS[month - 1]} ${year}` : '';
}

/**
 * "18 Sep 2026", for every customer-facing Vault date.
 *
 * Timestamp instants are resolved in Africa/Lagos. A bare YYYY-MM-DD is instead parsed as the
 * calendar date it represents, without constructing a local/UTC midnight that can shift its day.
 * Invalid values return an empty string rather than leaking "Invalid Date" into the interface.
 */
export function formatReadableDate(value: Date | string | null | undefined): string {
  if (!value) return '';

  if (typeof value === 'string') {
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (dateOnly) {
      return readableDate(Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3]));
    }
  }

  const instant = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(instant.getTime())) return '';

  const parts = LAGOS_DATE_PARTS.formatToParts(instant);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((candidate) => candidate.type === type)?.value);
  return readableDate(part('year'), part('month'), part('day'));
}
