/**
 * Typed date entry — YYYY/MM/DD, with the slashes inserted as the customer types.
 *
 * ## What was wrong
 *
 * The Tier 2 "Issue date" and "Expiry date" fields, and the BVN "Date of birth"
 * field, were bare text inputs: `placeholder="YYYY-MM-DD"`, `maxLength={10}`,
 * `onChangeText` writing the raw string through untouched. Nothing stopped the
 * customer typing `2000000`, and that is exactly what a screenshot of the live
 * screen showed sitting in "Issue date". The value then travelled to the server,
 * where `toPsbIdDate` rejects it — so the customer completed five steps, pressed
 * submit, and got an opaque failure for a field they were never guided on.
 *
 * ## Why year-first
 *
 * Year, then month, then day: the order PulsePay already asks for and the order the
 * API stores. Keeping the display order the same as the wire order means the only
 * difference between what the customer sees and what we send is the separator, so
 * there is no month/day ambiguity to get wrong — unlike a `type="date"` picker,
 * whose display order follows the BROWSER's locale and silently shows `mm/dd/yyyy`
 * to anyone whose Chrome is set to en-US.
 *
 * ## The approach
 *
 * `formatDateInput` is a pure, idempotent projection of "whatever is in the box
 * now" onto YYYY/MM/DD. It never emits a TRAILING separator: `2` → `2`, `2020` →
 * `2020`, `20200` → `2020/0`. That single rule is what makes backspace work. Had it
 * emitted `2020/` after four digits, deleting the `/` would re-add it on the next
 * keystroke and the caret would be stuck at the slash forever — the classic bug in
 * hand-rolled date masks. Because there is no trailing separator, deleting always
 * removes exactly one digit.
 *
 * Being stateless also means it is safe to run on restored drafts and on paste — and
 * because the order matches ISO, pasting `2020-01-15` yields `2020/01/15` rather
 * than a scrambled value.
 *
 * ## Why this is a shared package
 *
 * Both clients ask for the same three dates — Tier 2 issue and expiry, and the BVN
 * date of birth — and `@workspace/kyc-tier2` exists because the last time the two
 * apps each owned their own copy of a KYC field list, they drifted and the web app
 * shipped a bundle the provider rejected. A date mask has exactly the same failure
 * mode: two implementations means one of them eventually accepts what the other
 * rejects. So there is one copy, and both apps import it.
 *
 * The wire format stays `YYYY-MM-DD` via `parseDateInput().iso`. The server accepts
 * both that and `dd/MM/yyyy` (see `toPsbIdDate` / `toPsbDateOfBirth`), but sending
 * one canonical shape means the display format can change without touching the API.
 *
 * Tests live in the two app suites (`pulsepay-mobile/lib/__tests__/dateInput.test.ts`
 * and `pulsepay-web/src/__tests__/date-input.test.ts`) rather than beside this file,
 * because no suite globs test files under `lib/` — the one in `lib/nigeria` sits
 * there unrun, and a test that never executes is worse than no test at all.
 */

/** `YYYY/MM/DD`. */
export const DATE_INPUT_PLACEHOLDER = 'YYYY/MM/DD';

/** Length of a complete `YYYY/MM/DD` string — the `maxLength` for the field. */
export const DATE_INPUT_MAX_LENGTH = 10;

const DIGITS_IN_A_DATE = 8;

/**
 * Project raw field text onto `YYYY/MM/DD`, inserting separators as digits arrive.
 *
 * Idempotent and total: any input produces a valid prefix of the mask, so this can
 * be called on every keystroke, on a paste, or on a value restored from storage.
 *
 * Never returns a trailing `/` — see the module comment for why that matters.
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
 * Turn a stored `YYYY-MM-DD` into the `YYYY/MM/DD` the field displays.
 *
 * Needed because a value can arrive from somewhere other than the keyboard: a
 * resumed Tier 2 draft, or a profile loaded after first render. Without this the
 * customer would see the ISO dashes they never typed, and the next keystroke would
 * reformat the whole field under them.
 *
 * Anything that is not a full ISO date is passed through `formatDateInput`, so a
 * half-typed display value survives a round trip unchanged.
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
 *
 * Errors are returned rather than thrown so a screen can render them under the
 * field; they are written for the customer, naming the field and saying what to do.
 *
 * `now` is injected so the future/past and age rules are testable against a fixed
 * date instead of whatever day CI happens to run on.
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

  // Month before day: "2020/13/13" should complain about the month the customer can
  // actually see is wrong, and a day check needs a known month length anyway.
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
