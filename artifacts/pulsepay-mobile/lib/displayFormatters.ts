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

const LAGOS_TIME_PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Africa/Lagos',
  hour: 'numeric',
  minute: '2-digit',
  hour12: false,
});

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

export function formatReadableTime(value: Date | string | null | undefined): string {
  if (!value) return '';

  const instant = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(instant.getTime())) return '';

  const parts = LAGOS_TIME_PARTS.formatToParts(instant);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((candidate) => candidate.type === type)?.value ?? '';

  const hour24 = Number(part('hour')) % 24;
  const minute = part('minute');
  if (!Number.isFinite(hour24) || !minute) return '';

  const meridiem = hour24 < 12 ? 'AM' : 'PM';
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${minute.padStart(2, '0')} ${meridiem}`;
}
