/**
 * What period a Statement of Account covers, shared by the server, web and mobile so
 * all three accept the same periods and give the same error messages.
 *
 * Avoids `Intl` (Hermes support for `timeZone` varies) and string `Date` parsing
 * (implementation-defined); dates are built from numeric parts. Nigeria is UTC+1 with
 * no daylight saving, so a fixed offset is exact.
 */

const LAGOS_OFFSET_MINUTES = 60;

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

/**
 * Abbreviations as `en-NG` renders them, matching what the PDF prints. September is
 * "Sept", not "Sep".
 */
const MONTH_ABBR = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sept", "Oct", "Nov", "Dec",
] as const;

const DAY_MS = 86_400_000;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** Days in a month, with the leap-year rule. `month` is 1-based. */
export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** The first instant of a calendar day in Lagos. */
export function lagosDayStart(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0) - LAGOS_OFFSET_MINUTES * 60_000);
}

/**
 * The last instant of a calendar day in Lagos: 23:59:59.999, not the next midnight,
 * so adjacent statement periods never share an instant.
 */
export function lagosDayEnd(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999) - LAGOS_OFFSET_MINUTES * 60_000);
}

/** The exact instants a calendar month begins and ends in Lagos. */
export function lagosMonthRange(year: number, month: number): { from: Date; to: Date } {
  return {
    from: lagosDayStart(year, month, 1),
    to: lagosDayEnd(year, month, daysInMonth(year, month)),
  };
}

/** The calendar date an instant falls on in Lagos, as `{ year, month, day }`. */
export function lagosParts(d: Date): { year: number; month: number; day: number } {
  const shifted = new Date(d.getTime() + LAGOS_OFFSET_MINUTES * 60_000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

/** The Lagos calendar date as "2026-08-13", the form the clients send. */
export function lagosYmd(d: Date): string {
  const { year, month, day } = lagosParts(d);
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/** A date as the statement prints it, e.g. "13 Aug 2026". */
export function shortDate(d: Date | null | undefined): string {
  if (!d) return "—";
  const { year, month, day } = lagosParts(new Date(d));
  return `${pad2(day)} ${MONTH_ABBR[month - 1]} ${year}`;
}

export interface Ymd {
  year: number;
  month: number;
  day: number;
}

/**
 * Strict `YYYY-MM-DD`. Returns null for anything else, including impossible dates
 * such as 31 February, which `Date` would roll forward.
 */
export function parseYmd(value: unknown): Ymd | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? "").trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

/** `{ year, month, day }` → "2026-08-13". */
export function formatYmd(d: Ymd): string {
  return `${d.year}-${pad2(d.month)}-${pad2(d.day)}`;
}

/**
 * Maximum days one statement may cover. Limits database and memory cost, and keeps
 * most customers under the 2,000-row cap (`MAX_ROWS` in statements.ts). 366 so any
 * twelve-month window fits, including one with a leap day.
 */
export const MAX_STATEMENT_DAYS = 366;

/** Inclusive day count of a resolved period. */
export function periodDays(from: Date, to: Date): number {
  return Math.round((to.getTime() - from.getTime() + 1) / DAY_MS);
}

export interface StatementPeriodInput {
  startDate?: unknown;
  endDate?: unknown;
  /** Legacy: the month-and-year shape a shipped mobile build still sends. */
  month?: unknown;
  year?: unknown;
}

export type StatementPeriodCode =
  | "PERIOD_REQUIRED"
  | "INVALID_DATE"
  | "RANGE_INVERTED"
  | "RANGE_IN_FUTURE"
  | "RANGE_TOO_LONG"
  | "INVALID_MONTH"
  | "INVALID_YEAR";

export type StatementPeriodResolution =
  | { ok: true; from: Date; to: Date }
  | { ok: false; code: StatementPeriodCode; message: string };

/**
 * Turn a client request into a period, or the reason it is invalid.
 *
 * Accepts `startDate`/`endDate` (`YYYY-MM-DD`), and legacy `month`/`year` for an
 * installed Android build that still sends it.
 */
export function resolveStatementPeriod(
  input: StatementPeriodInput,
  now: Date = new Date(),
): StatementPeriodResolution {
  const has = (v: unknown) => v !== undefined && v !== null && v !== "";

  if (has(input.startDate) || has(input.endDate)) {
    if (!has(input.startDate) || !has(input.endDate)) {
      return { ok: false, code: "PERIOD_REQUIRED", message: "Choose both a start date and an end date." };
    }
    const start = parseYmd(input.startDate);
    const end = parseYmd(input.endDate);
    if (!start || !end) {
      return {
        ok: false,
        code: "INVALID_DATE",
        message: "Dates must be real calendar dates in YYYY-MM-DD form.",
      };
    }

    const from = lagosDayStart(start.year, start.month, start.day);
    const to = lagosDayEnd(end.year, end.month, end.day);

    if (from.getTime() > to.getTime()) {
      return { ok: false, code: "RANGE_INVERTED", message: "Your start date comes after your end date." };
    }
    /*
     * A future start is refused because it can only produce an empty statement. A
     * future end is allowed; the assembler clamps the printed period.
     */
    if (from.getTime() > now.getTime()) {
      return {
        ok: false,
        code: "RANGE_IN_FUTURE",
        message: "That start date is in the future. Choose a date up to today.",
      };
    }
    if (periodDays(from, to) > MAX_STATEMENT_DAYS) {
      return {
        ok: false,
        code: "RANGE_TOO_LONG",
        message:
          "A statement can cover up to 12 months at a time. Choose a shorter range, " +
          "or export the period in two parts.",
      };
    }

    return { ok: true, from, to };
  }

  // Legacy month/year.
  if (!has(input.month) || !has(input.year)) {
    return { ok: false, code: "PERIOD_REQUIRED", message: "Choose the dates you want a statement for." };
  }
  const m = Number(input.month);
  const y = Number(input.year);
  if (!Number.isInteger(m) || m < 1 || m > 12) {
    return { ok: false, code: "INVALID_MONTH", message: "Month must be a number from 1 to 12." };
  }
  const thisYear = lagosParts(now).year;
  if (!Number.isInteger(y) || y < 2000 || y > thisYear) {
    return { ok: false, code: "INVALID_YEAR", message: `Year must be between 2000 and ${thisYear}.` };
  }
  return { ok: true, ...lagosMonthRange(y, m) };
}

/**
 * Label for the period in subjects, emails and headings. An exact calendar month is
 * named as the month ("August 2026"); anything else by its endpoints.
 */
export function statementPeriodLabel(from: Date, to: Date): string {
  const start = lagosParts(from);
  const whole = lagosMonthRange(start.year, start.month);
  if (from.getTime() === whole.from.getTime() && to.getTime() === whole.to.getTime()) {
    return `${MONTH_NAMES[start.month - 1]} ${start.year}`;
  }
  if (lagosYmd(from) === lagosYmd(to)) return shortDate(from);
  return `${shortDate(from)} – ${shortDate(to)}`;
}

/** `PulsePay-Statement-2026-08.pdf`, or `…-2026-03-15-to-2026-08-20.pdf` for a range. */
export function statementFilename(from: Date, to: Date): string {
  const start = lagosParts(from);
  const whole = lagosMonthRange(start.year, start.month);
  if (from.getTime() === whole.from.getTime() && to.getTime() === whole.to.getTime()) {
    return `PulsePay-Statement-${start.year}-${pad2(start.month)}.pdf`;
  }
  return `PulsePay-Statement-${lagosYmd(from)}-to-${lagosYmd(to)}.pdf`;
}

export type StatementPresetId =
  | "last_30_days"
  | "last_3_months"
  | "last_6_months"
  | "ytd"
  | "custom";

export interface StatementPreset {
  id: StatementPresetId;
  label: string;
}

/** The period shortcuts in display order, shared by web and mobile. */
export const STATEMENT_PRESETS: readonly StatementPreset[] = [
  { id: "last_30_days", label: "Last 30 days" },
  { id: "last_3_months", label: "Last 3 months" },
  { id: "last_6_months", label: "Last 6 months" },
  { id: "ytd", label: "Year to date" },
  { id: "custom", label: "Custom range" },
] as const;

/** `today` minus `months`, clamped to a real day: 31 May less 3 months is 28 February. */
function monthsBefore(day: Ymd, months: number): Ymd {
  const zeroBased = day.month - 1 - months;
  const year = day.year + Math.floor(zeroBased / 12);
  const month = ((zeroBased % 12) + 12) % 12 + 1;
  return { year, month, day: Math.min(day.day, daysInMonth(year, month)) };
}

/**
 * The inclusive `YYYY-MM-DD` range for a shortcut. Every preset ends today, and
 * "Last 30 days" includes today. `custom` returns null.
 */
export function presetRange(
  preset: StatementPresetId,
  today: Ymd,
): { startDate: string; endDate: string } | null {
  if (preset === "custom") return null;
  const endDate = formatYmd(today);

  if (preset === "last_30_days") {
    const start = new Date(Date.UTC(today.year, today.month - 1, today.day) - 29 * DAY_MS);
    return {
      startDate: `${start.getUTCFullYear()}-${pad2(start.getUTCMonth() + 1)}-${pad2(start.getUTCDate())}`,
      endDate,
    };
  }
  if (preset === "last_3_months") return { startDate: formatYmd(monthsBefore(today, 3)), endDate };
  if (preset === "last_6_months") return { startDate: formatYmd(monthsBefore(today, 6)), endDate };
  // Year to date.
  return { startDate: `${today.year}-01-01`, endDate };
}

/** Today's date in Lagos. */
export function lagosToday(now: Date = new Date()): Ymd {
  return lagosParts(now);
}


/*
 * Calendar-month windows for the money analytics. These are half-open `[from, until)`
 * for SQL predicates, unlike the closed `lagosMonthRange` used for statements. Do not
 * use `new Date(y, m, 1)`: on a UTC host the month would start at 01:00 WAT.
 */

/** A Lagos calendar month, identified the way a customer names it. */
export interface MonthKey {
  year: number;
  /** 1–12, one-based like `lagosParts`. */
  month: number;
}

/** A half-open instant range covering one Lagos calendar month. */
export interface MonthWindow extends MonthKey {
  /** Inclusive: the first instant of the 1st, in Lagos. */
  from: Date;
  /** Exclusive: the first instant of the following month. */
  until: Date;
  /** For example "September 2026". */
  label: string;
}

/**
 * The half-open window for one Lagos calendar month. `month` is 1-based and not
 * normalised; use `shiftMonth` to move between months.
 */
export function lagosMonthWindow(year: number, month: number): MonthWindow {
  const from = lagosDayStart(year, month, 1);
  // shiftMonth handles the December to January rollover.
  const next = shiftMonth({ year, month }, 1);
  return {
    year,
    month,
    from,
    until: lagosDayStart(next.year, next.month, 1),
    label: `${MONTH_NAMES[month - 1]} ${year}`,
  };
}

/** Which Lagos calendar month an instant falls in. Defaults to now. */
export function currentLagosMonth(now: Date = new Date()): MonthKey {
  const { year, month } = lagosParts(now);
  return { year, month };
}

/**
 * Move a month key by `delta` months, rolling the year over. Uses absolute months
 * because `Date.setMonth` on the 31st can skip a month.
 */
export function shiftMonth(key: MonthKey, delta: number): MonthKey {
  const absolute = key.year * 12 + (key.month - 1) + delta;
  return {
    year: Math.floor(absolute / 12),
    month: (((absolute % 12) + 12) % 12) + 1,
  };
}

/** `{ year: 2026, month: 9 }` to `"2026-09"`, the wire format. */
export function formatMonthKey(key: MonthKey): string {
  return `${key.year}-${pad2(key.month)}`;
}

/**
 * Parse `"2026-09"` strictly, or return null. Callers treat null as the current month,
 * never as "all time".
 */
export function parseMonthKey(value: unknown): MonthKey | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) return null;
  // PulsePay did not exist before 2020; very large years are corrupt requests.
  if (year < 2020 || year > 2100) return null;
  return { year, month };
}

/** Compare two month keys: negative if `a` is earlier. */
export function compareMonths(a: MonthKey, b: MonthKey): number {
  return a.year * 12 + a.month - (b.year * 12 + b.month);
}

/**
 * Whether this month is after the current one. The month navigator uses it to stop at
 * the present instead of showing ₦0.00 for a future month.
 */
export function isFutureMonth(key: MonthKey, now: Date = new Date()): boolean {
  return compareMonths(key, currentLagosMonth(now)) > 0;
}

/**
 * Clamp future months to the current one. There is no lower clamp, since an empty
 * past month is a valid answer.
 */
export function clampMonth(key: MonthKey, now: Date = new Date()): MonthKey {
  return isFutureMonth(key, now) ? currentLagosMonth(now) : key;
}


// Amounts in words, re-exported so consumers use the package's single entry point.
export { amountToWords, wholeNumberToWords, MAX_SPELLABLE } from "./amountWords";
