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
 * The clock parts of an instant, in the same timezone `formatReadableDate` resolves instants in.
 *
 * `hour12: false` deliberately, even though the OUTPUT is a 12-hour clock: the meridiem and the
 * 12-hour wrap are computed below from the 24-hour value. Asking Intl for `hour12: true` and
 * reading its `dayPeriod` part hands the exact rendering to whatever ICU build the device ships —
 * recent ones separate the meridiem with U+202F (a narrow no-break space) rather than U+0020, and
 * older Hermes builds emit "PM" where newer ones emit "pm". Neither is wrong; both would make the
 * ticket disagree with `timeLabel` in `lib/autoFundLogic.ts`, which is the "1:00 PM" style this is
 * supposed to match. So Intl is asked only for the timezone arithmetic, which is the part that
 * genuinely needs a database.
 */
const LAGOS_TIME_PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Africa/Lagos',
  hour: 'numeric',
  minute: '2-digit',
  hour12: false,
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


/**
 * "5:28 PM", for a customer-facing time of day.
 *
 * ## Why a 12-hour clock
 *
 * The card transaction ticket rendered `17:28`. Nothing else a customer reads in this product uses
 * a 24-hour clock — the Vault schedule copy says "1:00 PM" (`timeLabel` in `lib/autoFundLogic.ts`)
 * — and a disputed charge is usually identified by its TIME, so it is the one field on the ticket
 * most likely to be read aloud to support. This produces exactly the same shape `timeLabel` does,
 * so the two cannot read as two different products.
 *
 * ## Same timezone basis as `formatReadableDate`
 *
 * Both resolve an instant in Africa/Lagos, which matters more than it looks: the ticket shows the
 * date and the time as two separate rows, and resolving them in different zones could put them on
 * different days for a charge made near midnight.
 *
 * Invalid and absent values return an empty string rather than leaking "Invalid Date", exactly as
 * `formatReadableDate` does — the ticket rows render "—" for an empty value.
 */
export function formatReadableTime(value: Date | string | null | undefined): string {
  if (!value) return '';

  const instant = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(instant.getTime())) return '';

  const parts = LAGOS_TIME_PARTS.formatToParts(instant);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((candidate) => candidate.type === type)?.value ?? '';

  // `hour12: false` renders midnight as "24" in some ICU builds and "0" in others. Both mean the
  // same instant, and `% 24` folds them together before the 12-hour wrap below.
  const hour24 = Number(part('hour')) % 24;
  const minute = part('minute');
  if (!Number.isFinite(hour24) || !minute) return '';

  const meridiem = hour24 < 12 ? 'AM' : 'PM';
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${minute.padStart(2, '0')} ${meridiem}`;
}
