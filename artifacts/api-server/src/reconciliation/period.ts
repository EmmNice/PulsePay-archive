import { BUSINESS_TIMEZONE, zonedDayBounds, zonedDayString } from "../time/businessDay";

/**
 * The business day a nightly close reports on.
 *
 * Split out of the reconciliation job because it was the part that was wrong, and because it cannot be
 * tested where it was: a closure inside route registration, reachable only by booting the whole HTTP
 * surface.
 *
 * Two separate things are being got right here.
 *
 * **Which day.** `asOf` is the scheduled anchor the pass is accountable for, not the wall clock. The
 * close is anchored at 23:59; if the process was down then and the pass recovers at 00:30, the anchor it
 * missed belongs to the day that ended, and that is the day the report has to cover. Derived from
 * `new Date()` instead, the recovery run files a report dated today, containing thirty minutes of data,
 * declaring no discrepancies — a compliance record that is worse than the missing one it replaced,
 * because it looks like an answer.
 *
 * **Whose day.** The day boundaries are Nigeria's, not UTC's. A UTC-anchored close cut the day at 01:00
 * WAT, so an hour of every Nigerian day was counted against the previous one — and the report a
 * Nigerian operator opened for "Monday" was Monday 01:00 to Tuesday 01:00. The window is now the Lagos
 * calendar day, converted to UTC instants at the boundary because that is what the timestamps are
 * stored in. Nothing about storage changes.
 */
export interface ReportingPeriod {
  /** Inclusive UTC instant the business day starts. For Lagos, 23:00 on the previous UTC date. */
  periodStart: Date;
  /** Inclusive UTC instant the business day ends, at millisecond resolution. */
  periodEnd: Date;
  /** The business day as `YYYY-MM-DD` in the business timezone. The label the report is filed under. */
  reportingDay: string;
}

export function dailyReportingPeriod(asOf: Date, timeZone: string = BUSINESS_TIMEZONE): ReportingPeriod {
  /*
   * Bounded at BOTH ends. The original queries filtered on `>= periodStart` alone, which was harmless
   * only because the job could not run except at 23:59 — an unbounded "today onwards" and "today" are
   * the same window at that moment. They stop being the same the first time a pass runs late, which is
   * exactly what recovery does, and the report would then absorb the following day's rows.
   */
  const { start, end } = zonedDayBounds(asOf, timeZone);
  return { periodStart: start, periodEnd: end, reportingDay: zonedDayString(asOf, timeZone) };
}

/** The `YYYY-MM-DD` business day the report is filed under. */
export function reportingDay(asOf: Date, timeZone: string = BUSINESS_TIMEZONE): string {
  return zonedDayString(asOf, timeZone);
}
