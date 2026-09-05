/**
 * What period a Statement of Account covers.
 *
 * Shared by all three platforms on purpose. The server decides what is allowed, and
 * both clients need to ask for periods the server will accept, offer the same
 * shortcuts, and explain a rejection in the same words. When that logic lived in the
 * route handlers it existed twice and the two copies disagreed: the email route took
 * only a month and enforced no span limit, while the download route took a free date
 * range and capped it at 800 days. Same feature, two contracts.
 *
 * Deliberately free of `Intl`, `Date` parsing of strings, and any platform API:
 *
 *   - Hermes on React Native ships a partial `Intl`, and `timeZone` support in
 *     particular varies by platform and OS version. Formatting a statement period
 *     differently on an old Android than on the server is exactly the kind of bug
 *     that only appears on a customer's phone.
 *   - `new Date("2026-03-15")` is UTC midnight, and `new Date("2026-3-15")` is
 *     implementation-defined. Every date here is built from explicit numeric parts.
 *
 * Nigeria is permanently UTC+1 and has never observed daylight saving, so a fixed
 * offset is not a simplification — it is the whole zone.
 */

const LAGOS_OFFSET_MINUTES = 60;

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

/**
 * Abbreviations as `en-NG` renders them, which is what the PDF has always printed.
 *
 * Note "Sept", not "Sep". That is what `toLocaleDateString("en-NG", { month: "short" })`
 * produces, and this list replaced that call — so anything other than "Sept" would
 * silently change the date on every September statement.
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

// ── Lagos instants ───────────────────────────────────────────────────────────

/** The first instant of a calendar day in Lagos. */
export function lagosDayStart(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0) - LAGOS_OFFSET_MINUTES * 60_000);
}

/**
 * The last instant of a calendar day in Lagos: 23:59:59.999, not the next midnight.
 *
 * One millisecond short so that two adjacent periods cannot both contain the same
 * instant. That matters more than it looks: a customer exporting January–June and
 * July–December must be able to add the two statements together and get the year,
 * with nothing counted twice and nothing missing.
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

/** The calendar date an instant falls on **in Lagos**, as `{ year, month, day }`. */
export function lagosParts(d: Date): { year: number; month: number; day: number } {
  const shifted = new Date(d.getTime() + LAGOS_OFFSET_MINUTES * 60_000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

/** "2026-08-13" — the Lagos calendar date, in the form the clients send. */
export function lagosYmd(d: Date): string {
  const { year, month, day } = lagosParts(d);
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/** "13 Aug 2026" — a date as the statement prints it. */
export function shortDate(d: Date | null | undefined): string {
  if (!d) return "—";
  const { year, month, day } = lagosParts(new Date(d));
  return `${pad2(day)} ${MONTH_ABBR[month - 1]} ${year}`;
}

// ── Parsing ──────────────────────────────────────────────────────────────────

export interface Ymd {
  year: number;
  month: number;
  day: number;
}

/**
 * Strict `YYYY-MM-DD`.
 *
 * Returns null for anything else, including dates that look real but are not:
 * `Date` rolls 31 February forward to 3 March, and a statement that silently covers
 * a different period than the one asked for is worse than an error message.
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

// ── The limit ────────────────────────────────────────────────────────────────

/**
 * How much history one statement may cover: twelve months, plus the inclusive day.
 *
 * Two independent reasons, and they agree:
 *
 *   - Cost. The assembler pulls the period's transactions AND its revenue rows, then
 *     walks the result twice to derive balances and fees. Unbounded, one customer
 *     asking for "everything" makes the database do work proportional to their entire
 *     history while holding a connection open and a PDF in memory.
 *   - Honesty. The document is capped at 2,000 transactions (`MAX_ROWS` in
 *     statements.ts) and prints an admission when it truncates. A period limit that
 *     keeps ordinary customers under the row cap is what keeps the output a statement
 *     rather than a silently incomplete export.
 *
 * 366 rather than 365 so every twelve-month window is expressible, including one
 * containing a leap day, and so "1 January to 31 December" is never off by one.
 */
export const MAX_STATEMENT_DAYS = 366;

/** Inclusive day count of a resolved period. */
export function periodDays(from: Date, to: Date): number {
  return Math.round((to.getTime() - from.getTime() + 1) / DAY_MS);
}

// ── Resolution ───────────────────────────────────────────────────────────────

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
 * Turn what a client asked for into a period, or into the reason it cannot be one.
 *
 * The server calls this to decide; both clients call it to check before asking, so a
 * customer sees the same sentence whether it was caught locally or returned by the
 * API. Both request shapes are accepted:
 *
 *   - `startDate`/`endDate` (`YYYY-MM-DD`) is the contract.
 *   - `month`/`year` is kept working because an Android build that sends it is already
 *     installed on testers' phones, and a server deploy they cannot see coming should
 *     not turn their statement screen into a validation error.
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
     * A future START is refused; a future END is not.
     *
     * "1 August to 31 August" asked on 20 August is an ordinary request for the month
     * so far, and the assembler clamps the printed period at generation time, so the
     * document still tells the truth about what it covers. A start after today can
     * only ever produce an empty statement, and an empty PDF is a worse answer than
     * saying why.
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

  // ── Legacy month/year ─────────────────────────────────────────────────────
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

// ── Naming ───────────────────────────────────────────────────────────────────

/**
 * What to call the period in a subject line, an email body, a filename or a heading.
 *
 * A range that happens to be exactly one calendar month is named as that month,
 * because "August 2026" is what a customer calls it and what they will search their
 * inbox for. Everything else is named by its endpoints. The document itself always
 * prints both dates regardless — this is only the label.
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

// ── Shortcuts the customer actually taps ─────────────────────────────────────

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

/**
 * The shortcuts, in the order they are shown. Same list, same order, same wording on
 * web and mobile — a customer who learns the screen on their phone should recognise it
 * on a laptop.
 */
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
 * The date range a shortcut means, both dates inclusive, as `YYYY-MM-DD`.
 *
 * Every preset ends today, because a customer picking "last 3 months" wants their
 * history up to now, not up to the end of last month. `custom` returns null: it is
 * the absence of a shortcut, and the caller keeps whatever the customer typed.
 *
 * "Last 30 days" counts today as one of the 30 — 30 rows on a calendar, not 31.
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

/** Today's date in Lagos, which is the only "today" a Nigerian bank statement has. */
export function lagosToday(now: Date = new Date()): Ymd {
  return lagosParts(now);
}


/* ────────────────────────────────────────────────────────────────────────────
 * Calendar-month windows, for the money analytics
 *
 * ## Why these exist alongside `lagosMonthRange`
 *
 * `lagosMonthRange` is built for STATEMENTS: it returns a closed range ending at
 * 23:59:59.999 so a customer can export Jan–Jun and Jul–Dec, add them together, and get
 * the year with nothing double-counted. That is exactly right for a document.
 *
 * It is the wrong shape for a SQL predicate. `createdAt <= 23:59:59.999` silently drops any
 * row written in the final millisecond of the month, and the fix people reach for —
 * `<= nextMonthStart` — counts the first instant of the next month twice. A half-open
 * window `[from, until)` has neither failure and is the form every date predicate in the
 * money analytics should use.
 *
 * ## And why the analytics could not just use `new Date(y, m, 1)`
 *
 * That is what they did, and it is a local-timezone constructor. On a UTC host — which is
 * the default for a container — "start of month" is `00:00 UTC on the 1st`, which is
 * **01:00 WAT**. So a Lagos customer's month reset an hour late: money spent between
 * midnight and 1am on the 1st landed in the previous month's totals, and the month LABEL
 * could name the wrong month for that hour. Nigeria is permanently UTC+1, so the boundary
 * is knowable exactly; there was simply no shared helper that did it, and these are it.
 * ──────────────────────────────────────────────────────────────────────────── */

/** A Lagos calendar month, identified the way a customer names it. */
export interface MonthKey {
  year: number;
  /** 1–12. One-based, matching `lagosParts` and every other function here. */
  month: number;
}

/** A half-open instant range covering one Lagos calendar month. */
export interface MonthWindow extends MonthKey {
  /** Inclusive: the first instant of the 1st, in Lagos. */
  from: Date;
  /** EXCLUSIVE: the first instant of the following month. See the note above. */
  until: Date;
  /** "September 2026" — what the customer calls it. */
  label: string;
}

/**
 * The half-open window for one Lagos calendar month.
 *
 * `month` is 1-based and is NOT normalised — pass 13 and you get a nonsense window rather
 * than January of the next year. Use `shiftMonth` to move between months, which does
 * normalise, so the rollover arithmetic lives in exactly one place.
 */
export function lagosMonthWindow(year: number, month: number): MonthWindow {
  const from = lagosDayStart(year, month, 1);
  // Day 1 of the next month, via shiftMonth so December → January is not special-cased here.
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
 * Move a month key by `delta` months, rolling the year over.
 *
 * Implemented in absolute months rather than by adjusting a `Date`, because
 * `date.setMonth(date.getMonth() - 1)` on the 31st lands in the wrong month — the classic
 * bug that makes "previous month" skip February. There is no day here to overflow.
 */
export function shiftMonth(key: MonthKey, delta: number): MonthKey {
  const absolute = key.year * 12 + (key.month - 1) + delta;
  return {
    year: Math.floor(absolute / 12),
    month: (((absolute % 12) + 12) % 12) + 1,
  };
}

/** `{ year: 2026, month: 9 }` → `"2026-09"`. The form the clients put on the wire. */
export function formatMonthKey(key: MonthKey): string {
  return `${key.year}-${pad2(key.month)}`;
}

/**
 * Parse `"2026-09"`, or null.
 *
 * Strict: a four-digit year, a two-digit 01–12 month, nothing else. Anything looser and a
 * typo becomes a window over a month that does not exist, which the caller would then
 * report totals for. Null means "fall back to the current month" — never "show everything",
 * because an unbounded total is the bug this whole change removes.
 */
export function parseMonthKey(value: unknown): MonthKey | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) return null;
  /*
   * A sanity floor and ceiling on the year. PulsePay did not exist before 2020 and a
   * four-digit year in the 9000s is a corrupted request, not a customer browsing ahead.
   */
  if (year < 2020 || year > 2100) return null;
  return { year, month };
}

/** Compare two month keys: negative if `a` is earlier. */
export function compareMonths(a: MonthKey, b: MonthKey): number {
  return a.year * 12 + a.month - (b.year * 12 + b.month);
}

/**
 * Is this month later than the one we are in?
 *
 * The month navigator uses this to refuse to move forward past the present. A future month
 * is not an error to report — it is a window with no transactions in it, which would render
 * as a confident ₦0.00 for a month that has not happened. Disabling the control says the
 * same thing more honestly.
 */
export function isFutureMonth(key: MonthKey, now: Date = new Date()): boolean {
  return compareMonths(key, currentLagosMonth(now)) > 0;
}

/**
 * Clamp a month to the range a customer may look at.
 *
 * Future months clamp to the current one. There is deliberately no lower clamp: an account
 * opened this year has no transactions in 2021, and an empty month is a true answer that
 * the screen can state ("no transactions in March 2021"). Only the future is a question the
 * data cannot answer.
 */
export function clampMonth(key: MonthKey, now: Date = new Date()): MonthKey {
  return isFutureMonth(key, now) ? currentLagosMonth(now) : key;
}


/* ────────────────────────────────────────────────────────────────────────────
 * Amounts in words
 *
 * Re-exported from here so every consumer keeps importing this package by its single entry
 * point, which is what `package.json`'s `main` points at. See `amountWords.ts` for why the
 * spelling lives in the shared package rather than in either client: the same preview appears
 * on the mobile transfer screen, the web transfer form and the admin ledger adjustment, and
 * three copies of number-to-words is three chances to disagree about ₦1,500,000.
 * ──────────────────────────────────────────────────────────────────────────── */
export { amountToWords, wholeNumberToWords, MAX_SPELLABLE } from "./amountWords";
