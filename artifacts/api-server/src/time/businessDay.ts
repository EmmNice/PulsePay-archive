/**
 * Business days and business-hour anchors in a named timezone.
 *
 * Timestamps are stored as UTC instants, but a business day is a Lagos day: a close anchored at
 * 23:59 UTC would file Monday's report at 00:59 Tuesday WAT. The timezone is a required argument
 * with no default, so nothing depends on the host's local time. Functions here return UTC instants.
 *
 * Africa/Lagos is UTC+1 with no daylight saving, but the conversion is written generally rather than
 * hardcoding the offset.
 */

/** Nigeria. The business timezone for reporting and customer-facing schedules. */
export const BUSINESS_TIMEZONE = "Africa/Lagos";

export interface ZonedParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number;
  second: number;
}

/**
 * `h23` rather than `hour12: false`, which yields hour "24" for midnight on some ICU builds and would
 * put every midnight instant on the wrong day after arithmetic.
 */
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/** The wall-clock reading in `timeZone` at a given UTC instant. */
export function zonedParts(instant: Date, timeZone: string): ZonedParts {
  const parts = formatterFor(timeZone).formatToParts(instant);
  const get = (type: string): number => {
    const found = parts.find((p) => p.type === type);
    if (!found) throw new Error(`timezone ${timeZone}: no ${type} in formatted output`);
    return Number(found.value);
  };
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour") % 24,
    minute: get("minute"),
    second: get("second"),
  };
}

/** `timeZone`'s offset from UTC at `instant`, in milliseconds. Positive east of Greenwich. */
export function zoneOffsetMs(instant: Date, timeZone: string): number {
  const p = zonedParts(instant, timeZone);
  const asIfUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, instant.getUTCMilliseconds());
  return asIfUtc - instant.getTime();
}

/**
 * The UTC instant at which `timeZone`'s clock reads the given wall-clock time.
 *
 * Two passes, because the offset depends on the instant being solved for; the second corrects a
 * guess that landed across a transition. A time inside a spring-forward gap resolves to the next
 * instant the clock reads at or after it, rather than throwing.
 */
export function zonedTimeToUtc(parts: ZonedParts, timeZone: string, ms = 0): Date {
  const naive = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, ms);

  let instant = naive - zoneOffsetMs(new Date(naive), timeZone);
  instant = naive - zoneOffsetMs(new Date(instant), timeZone);

  return new Date(instant);
}

/** The business day `instant` falls on, as `YYYY-MM-DD` in `timeZone`. */
export function zonedDayString(instant: Date, timeZone: string): string {
  const { year, month, day } = zonedParts(instant, timeZone);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * The half-open business day containing `instant`, as UTC instants.
 *
 * `end` is inclusive at millisecond resolution, matching the reporting queries. For Lagos a day runs
 * from 23:00 UTC the previous date to 22:59:59.999Z on the date itself.
 */
export function zonedDayBounds(instant: Date, timeZone: string): { start: Date; end: Date } {
  const { year, month, day } = zonedParts(instant, timeZone);
  const start = zonedTimeToUtc({ year, month, day, hour: 0, minute: 0, second: 0 }, timeZone);
  const endExclusive = new Date(start.getTime() + 25 * 60 * 60_000);
  // Re-derive from the following midnight so a day that is 23 or 25 hours long is still bounded exactly.
  const next = zonedParts(endExclusive, timeZone);
  const nextStart = zonedTimeToUtc(
    { year: next.year, month: next.month, day: next.day, hour: 0, minute: 0, second: 0 },
    timeZone,
  );
  return { start, end: new Date(nextStart.getTime() - 1) };
}

/**
 * The most recent occurrence of `hour:minute` in `timeZone`, at or before `now`.
 *
 * Returns the anchor rather than a boolean so a pass recovering after an outage knows which day it
 * is accountable for.
 */
export function lastZonedOccurrence(
  anchor: { hour: number; minute?: number },
  now: Date,
  timeZone: string,
): Date {
  const { year, month, day } = zonedParts(now, timeZone);
  const today = zonedTimeToUtc(
    { year, month, day, hour: anchor.hour, minute: anchor.minute ?? 0, second: 0 },
    timeZone,
  );

  if (today.getTime() <= now.getTime()) return today;

  // Step back a full day in the zone, not 24h in UTC, so a long or short day cannot skip an anchor.
  const yesterdayish = new Date(today.getTime() - 24 * 60 * 60_000);
  const y = zonedParts(yesterdayish, timeZone);
  return zonedTimeToUtc(
    { year: y.year, month: y.month, day: y.day, hour: anchor.hour, minute: anchor.minute ?? 0, second: 0 },
    timeZone,
  );
}
