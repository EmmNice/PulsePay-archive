/**
 * The calendar Fin reasons in.
 *
 * ## Why this exists
 *
 * Fin was handed dated transaction rows and never told what "now" was. Asked "how
 * much did I spend this week?", the deployed assistant answered:
 *
 *   > Note: I don't know today's exact date, so I can't precisely define "this
 *   > week." If some of these fall outside your week, let me know the date range.
 *
 * That is the correct thing for a model to say when it has no clock, and it is a
 * terrible thing for a financial assistant to say. Worse, two of the three
 * suggested questions the UI offers — "How much did I spend this week?" and "Am I
 * spending more than last month?" — asked for precisely what the prompt made
 * unanswerable.
 *
 * A language model cannot be trusted to do date arithmetic reliably, and it should
 * not have to. PulsePay knows the date, owns the ledger, and can compute period
 * totals exactly. So the periods are computed here in TypeScript and handed over
 * as finished figures; the model's job is to explain them, not to derive them.
 *
 * ## Africa/Lagos, deliberately
 *
 * Every customer is Nigerian and every amount is naira. "Today" means today in
 * Lagos, not UTC — at 00:30 WAT those differ by a calendar day, which would put a
 * transaction in the wrong week and make Fin's arithmetic disagree with the
 * customer's own statement. Lagos is UTC+1 year-round with no daylight saving, so
 * this needs no timezone database.
 *
 * ## Weeks start on Monday
 *
 * ISO-8601, which is what "this week" means to a Nigerian bank customer looking at
 * a Monday-to-Sunday statement. Sunday-start weeks would silently move a Sunday
 * transaction into the previous week's total.
 */

/** Lagos is UTC+1 all year. No DST, so a fixed offset is exact rather than lazy. */
const LAGOS_UTC_OFFSET_MINUTES = 60;

const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 24 * 60 * 60_000;

/** Shift an instant into Lagos wall-clock time, so getUTC* reads as local time. */
function toLagos(instant: Date): Date {
  return new Date(instant.getTime() + LAGOS_UTC_OFFSET_MINUTES * MS_PER_MINUTE);
}

/** Shift a Lagos wall-clock time back to a real instant. */
function fromLagos(lagosWallClock: Date): Date {
  return new Date(lagosWallClock.getTime() - LAGOS_UTC_OFFSET_MINUTES * MS_PER_MINUTE);
}

/** Midnight at the start of the Lagos day containing `instant`. */
export function startOfLagosDay(instant: Date): Date {
  const l = toLagos(instant);
  return fromLagos(
    new Date(Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate(), 0, 0, 0, 0)),
  );
}

/** Midnight at the start of the ISO week (Monday) containing `instant`. */
export function startOfLagosWeek(instant: Date): Date {
  const dayStart = startOfLagosDay(instant);
  const l = toLagos(dayStart);
  // getUTCDay(): 0 = Sunday. Monday-start means Sunday is 6 days into the week.
  const isoDayIndex = (l.getUTCDay() + 6) % 7;
  return new Date(dayStart.getTime() - isoDayIndex * MS_PER_DAY);
}

/** Midnight on the first day of the Lagos month containing `instant`. */
export function startOfLagosMonth(instant: Date): Date {
  const l = toLagos(instant);
  return fromLagos(new Date(Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), 1, 0, 0, 0, 0)));
}

/** Midnight on the first day of the month before the one containing `instant`. */
export function startOfPreviousLagosMonth(instant: Date): Date {
  const l = toLagos(instant);
  return fromLagos(new Date(Date.UTC(l.getUTCFullYear(), l.getUTCMonth() - 1, 1, 0, 0, 0, 0)));
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** `2026-08-15` in Lagos terms. Matches the format transaction rows use. */
export function lagosDateString(instant: Date): string {
  const l = toLagos(instant);
  const y = l.getUTCFullYear();
  const m = String(l.getUTCMonth() + 1).padStart(2, "0");
  const d = String(l.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** `Saturday, 15 August 2026 at 09:12 (WAT)` — what Fin tells the customer. */
export function lagosHumanTimestamp(instant: Date): string {
  const l = toLagos(instant);
  const weekday = WEEKDAYS[l.getUTCDay()];
  const month = MONTHS[l.getUTCMonth()];
  const hh = String(l.getUTCHours()).padStart(2, "0");
  const mm = String(l.getUTCMinutes()).padStart(2, "0");
  return `${weekday}, ${l.getUTCDate()} ${month} ${l.getUTCFullYear()} at ${hh}:${mm} (WAT)`;
}

/** `August 2026` — used to name a month in prose. */
export function lagosMonthName(instant: Date): string {
  const l = toLagos(instant);
  return `${MONTHS[l.getUTCMonth()]} ${l.getUTCFullYear()}`;
}

export interface PeriodWindow {
  /** How Fin should refer to it: "this week", "last month". */
  label: string;
  /** Inclusive start. */
  from: Date;
  /** Exclusive end. */
  to: Date;
}

/**
 * The named periods a customer actually asks about.
 *
 * Returned as explicit half-open windows so the same boundaries are used to
 * compute the figures and to describe them — the model is never left to infer
 * where a period starts.
 */
export function namedPeriods(now: Date = new Date()): {
  now: Date;
  today: PeriodWindow;
  thisWeek: PeriodWindow;
  lastWeek: PeriodWindow;
  thisMonth: PeriodWindow;
  lastMonth: PeriodWindow;
  last7Days: PeriodWindow;
  last30Days: PeriodWindow;
} {
  const todayStart = startOfLagosDay(now);
  const weekStart = startOfLagosWeek(now);
  const monthStart = startOfLagosMonth(now);
  const prevMonthStart = startOfPreviousLagosMonth(now);
  const lastWeekStart = new Date(weekStart.getTime() - 7 * MS_PER_DAY);

  return {
    now,
    today: { label: "today", from: todayStart, to: now },
    thisWeek: { label: "this week", from: weekStart, to: now },
    lastWeek: { label: "last week", from: lastWeekStart, to: weekStart },
    thisMonth: { label: `this month (${lagosMonthName(now)})`, from: monthStart, to: now },
    lastMonth: {
      label: `last month (${lagosMonthName(prevMonthStart)})`,
      from: prevMonthStart,
      to: monthStart,
    },
    /*
     * ── Rolling windows, because that is how customers actually ask ──────────────
     *
     * Asked "How much have I spent in last 30 days", the deployed assistant answered:
     * "Your records only go back to July 2026, so I can't give a precise 30-day window.
     * For the closest available view, you've spent ₦1,000.00 this month."
     *
     * Every part of that was avoidable. There WERE 30 days of records; there simply was
     * no 30-day total in the context, so the model reached for the nearest thing it had
     * and then explained the substitution as a limitation of the data. It read as the
     * assistant being unable to count.
     *
     * Calendar periods and rolling periods are different questions and both get asked.
     * "This month" on the 2nd of the month is two days; "the last 30 days" never is.
     *
     * Marked complete: these windows always end at `now` and are always exactly as long
     * as they claim, so there is no half-finished period to warn about — unlike
     * `thisMonth`, where comparing a partial month to a whole one is how you conclude
     * spending has collapsed.
     */
    last7Days: { label: "the last 7 days", from: new Date(now.getTime() - 7 * MS_PER_DAY), to: now },
    last30Days: {
      label: "the last 30 days",
      from: new Date(now.getTime() - 30 * MS_PER_DAY),
      to: now,
    },
  };
}
