/**
 * The calendar day a nightly close reports on.
 *
 * Split out of the reconciliation job because it was the part that was wrong, and because it cannot be
 * tested where it was: a closure inside route registration, reachable only by booting the whole HTTP
 * surface.
 *
 * `asOf` is the scheduled anchor the pass is accountable for, not the wall clock. The close is anchored
 * at 23:59; if the process was down then and the pass recovers at 00:30, the anchor it missed belongs to
 * the day that ended, and that is the day the report has to cover. Derived from `new Date()` instead,
 * the recovery run files a report dated today, containing thirty minutes of data, declaring no
 * discrepancies — a compliance record that is worse than the missing one it replaced, because it looks
 * like an answer.
 *
 * Local time throughout, matching the anchor. On a UTC host the day boundary is UTC midnight.
 */
export interface ReportingPeriod {
  periodStart: Date;
  periodEnd: Date;
}

export function dailyReportingPeriod(asOf: Date): ReportingPeriod {
  const periodStart = new Date(asOf);
  periodStart.setHours(0, 0, 0, 0);

  /*
   * Inclusive end of the same day. Both ends matter: the original queries filtered on
   * `>= periodStart` only, which was indistinguishable from a bounded window purely because the job
   * could not run except at 23:59. The first pass that ran after midnight would have swept the
   * following day's rows into the previous day's report.
   */
  const periodEnd = new Date(asOf);
  periodEnd.setHours(23, 59, 59, 999);

  return { periodStart, periodEnd };
}

/** The `YYYY-MM-DD` the report is filed under. */
export function reportingDay(asOf: Date): string {
  const { periodStart } = dailyReportingPeriod(asOf);
  const y = periodStart.getFullYear();
  const m = String(periodStart.getMonth() + 1).padStart(2, "0");
  const d = String(periodStart.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
