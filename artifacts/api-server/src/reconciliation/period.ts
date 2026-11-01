import { BUSINESS_TIMEZONE, zonedDayBounds, zonedDayString } from "../time/businessDay";

/**
 * The business day a nightly close reports on.
 *
 * `asOf` is the scheduled anchor (23:59) the pass is accountable for, not the wall clock, so a
 * recovery run at 00:30 reports on the day that ended rather than filing a near-empty report for today.
 * Day boundaries are Lagos calendar days, converted to UTC instants because timestamps are stored in UTC.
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
   * Bounded at both ends. A `>= periodStart` filter alone would absorb the next day's rows whenever
   * a pass runs late.
   */
  const { start, end } = zonedDayBounds(asOf, timeZone);
  return { periodStart: start, periodEnd: end, reportingDay: zonedDayString(asOf, timeZone) };
}

/** The `YYYY-MM-DD` business day the report is filed under. */
export function reportingDay(asOf: Date, timeZone: string = BUSINESS_TIMEZONE): string {
  return zonedDayString(asOf, timeZone);
}
