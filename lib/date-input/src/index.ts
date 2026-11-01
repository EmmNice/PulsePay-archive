/**
 * Typed date entry as YYYY/MM/DD, with the slashes inserted as the customer types.
 *
 * Year-first matches the wire order, so only the separator differs and there is no month/day
 * ambiguity (unlike `type="date"`, which follows the browser locale). `formatDateInput` never
 * emits a trailing separator, which keeps backspace working. The wire format is `YYYY-MM-DD` via
 * `parseDateInput().iso`. Shared so both apps validate the same way. Tests live in
 * `pulsepay-mobile/lib/__tests__/dateInput.test.ts` and `pulsepay-web/src/__tests__/date-input.test.ts`
 * because no suite runs tests under `lib/`.
 */

/** `YYYY/MM/DD`. */
export const DATE_INPUT_PLACEHOLDER = 'YYYY/MM/DD';

/** Length of a complete `YYYY/MM/DD` string, the `maxLength` for the field. */
export const DATE_INPUT_MAX_LENGTH = 10;

const DIGITS_IN_A_DATE = 8;

/**
 * Project raw field text onto `YYYY/MM/DD`, inserting separators as digits arrive.
 * Idempotent and total, so safe on every keystroke, paste or restored value. Never returns a trailing `/`.
 */
export function formatDateInput(raw: string): string {
  const digits = (raw ?? '').replace(/\D/g, '').slice(0, DIGITS_IN_A_DATE);
  const groups = [digits.slice(0, 4), digits.slice(4, 6), digits.slice(6, 8)];
  return groups.filter((group) => group.length > 0).join('/');
}

/** True once all eight digits are present. Used to defer errors while typing. */
export function isCompleteDateInput(display: string): boolean {
  return /^\d{4}\/\d{2}\/\d{2}$/.test(display ?? '');
}

/**
 * Turn a stored `YYYY-MM-DD` (a resumed draft or loaded profile) into the `YYYY/MM/DD` display.
 * Anything else goes through `formatDateInput`, so a half-typed value round-trips unchanged.
 */
export function toDateInputDisplay(stored: string | null | undefined): string {
  const raw = (stored ?? '').trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw);
  if (iso) {
    const [, year, month, day] = iso;
    return `${year}/${month}/${day}`;
  }
  return formatDateInput(raw);
}

/** Calendar and range limits for one field. All optional. */
export type DateInputRule = {
  /** Reject dates after today. For a date of birth or a document issue date. */
  notFuture?: boolean;
  /** Reject dates before today. For a document expiry date. */
  notPast?: boolean;
  /** Reject an age below this, in whole years. Used for the 18+ BVN check. */
  minAgeYears?: number;
  /** Reject an age above this. Catches a mistyped century. */
  maxAgeYears?: number;
  /** Reject a year before this. Catches `0020` where `2020` was meant. */
  earliestYear?: number;
  /** Field name used in messages, e.g. "issue date". */
  label?: string;
};

export type DateInputResult =
  | { ok: true; iso: string }
  /** `error` is customer-facing prose, ready to render under the field. */
  | { ok: false; error: string };

const MONTH_LENGTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2 && isLeapYear(year)) return 29;
  return MONTH_LENGTHS[month - 1];
}

/** Whole years elapsed, not counting a birthday that has not arrived yet. */
function completedYears(
  from: { year: number; month: number; day: number },
  to: { year: number; month: number; day: number },
): number {
  let years = to.year - from.year;
  if (to.month < from.month || (to.month === from.month && to.day < from.day)) years -= 1;
  return years;
}

/**
 * Validate a typed `YYYY/MM/DD` value and convert it to `YYYY-MM-DD`.
 * Returns customer-facing errors rather than throwing. `now` is injectable for tests.
 */
export function parseDateInput(
  display: string,
  rule: DateInputRule = {},
  now: Date = new Date(),
): DateInputResult {
  const label = rule.label ?? 'date';
  const value = (display ?? '').trim();

  if (!value) return { ok: false, error: `Enter the ${label} as ${DATE_INPUT_PLACEHOLDER}.` };

  if (!isCompleteDateInput(value)) {
    return { ok: false, error: `Enter the full ${label} as ${DATE_INPUT_PLACEHOLDER}.` };
  }

  const [yearText, monthText, dayText] = value.split('/');
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);

// Check the month before the day; the day check needs the month length.
  if (month < 1 || month > 12) {
    return { ok: false, error: 'The month must be between 01 and 12.' };
  }
  if (day < 1 || day > daysInMonth(year, month)) {
    return {
      ok: false,
      error: `The month you entered has ${daysInMonth(year, month)} days, so ${dayText} is not a date in it.`,
    };
  }
  if (rule.earliestYear !== undefined && year < rule.earliestYear) {
    return { ok: false, error: `Check the year — it should be ${rule.earliestYear} or later.` };
  }

  const today = { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() };
  const entered = { year, month, day };
  const asNumber = (d: typeof entered) => d.year * 10000 + d.month * 100 + d.day;

  if (rule.notFuture && asNumber(entered) > asNumber(today)) {
    return { ok: false, error: `That ${label} is in the future.` };
  }
  if (rule.notPast && asNumber(entered) < asNumber(today)) {
    return { ok: false, error: `That ${label} has already passed.` };
  }

  if (rule.minAgeYears !== undefined || rule.maxAgeYears !== undefined) {
    const age = completedYears(entered, today);
    if (rule.minAgeYears !== undefined && age < rule.minAgeYears) {
      return { ok: false, error: `You must be at least ${rule.minAgeYears} to open an account.` };
    }
    if (rule.maxAgeYears !== undefined && age > rule.maxAgeYears) {
      return { ok: false, error: 'Check the year of birth you entered.' };
    }
  }

  return { ok: true, iso: `${yearText}-${monthText}-${dayText}` };
}

/** The rule for a date of birth: real, past, and an adult. */
export const DATE_OF_BIRTH_RULE: DateInputRule = {
  label: 'date of birth',
  notFuture: true,
  minAgeYears: 18,
  maxAgeYears: 120,
  earliestYear: 1900,
};

/** The rule for a document issue date: real, and not in the future. */
export const ID_ISSUE_DATE_RULE: DateInputRule = {
  label: 'issue date',
  notFuture: true,
  earliestYear: 1900,
};

/** The rule for a document expiry date: real, and still valid today. */
export const ID_EXPIRY_DATE_RULE: DateInputRule = {
  label: 'expiry date',
  notPast: true,
  earliestYear: 1900,
};
