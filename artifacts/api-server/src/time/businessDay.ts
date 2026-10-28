/**
 * Business days and business-hour anchors in a named timezone.
 *
 * ## Why this exists
 *
 * Every timestamp in the database is a UTC instant and stays that way — that is the only sane way to
 * store a moment. But a *business day* is not a UTC concept. PulsePay's customers, its support hours and
 * its reconciliation obligations are all in Nigeria, so "the takings for Monday" means Monday in Lagos,
 * and a daily close anchored at 23:59 UTC closes the Nigerian day an hour late: it files Monday's report
 * at 00:59 Tuesday WAT, having already counted the first hour of Tuesday as Monday's.
 *
 * The anchors used to come from `Date.prototype.setHours`, which silently means "whatever timezone this
 * process happens to be in". On the servers that is UTC, so the intent was invisible in the code and would
 * have changed if the host ever did. The timezone is now a required, explicit argument. There is no
 * default: a function that guesses a timezone is how the wrong day gets reported.
 *
 * ## What is NOT changed by this
 *
 * Storage. `zonedDayBounds` returns UTC instants, and those are what get written and compared. This
 * module converts at the edge — business intent in, UTC out — and nothing downstream has to know.
 *
 * Africa/Lagos has observed UTC+1 with no daylight saving since 1919, so in practice the arithmetic here
 * is a fixed offset. It is written generally anyway, because a fixed offset hardcoded as `+1` is a lie
 * that holds until it doesn't, and because the conversion is the part worth testing once rather than
 * reasoning about per call site.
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
 * Resolved by iteration because the offset depends on the instant, and the instant is what we are
 * solving for. Two passes settle it for every real zone: the first uses the offset near the guess, the
 * second corrects it if that guess landed the other side of a transition. Africa/Lagos has no
 * transitions, so the first pass is already exact there.
 *
 * On a zone that *does* observe daylight saving, a wall-clock time inside a spring-forward gap does not
 * exist. This returns the instant the clock next reads at or after it rather than throwing, because a
 * scheduler that raises on one day a year is worse than one that fires a minute late.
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
 * `end` is inclusive at millisecond resolution (…T22:59:59.999Z for Lagos), matching how the existing
 * reporting queries are written. For Lagos a day runs 23:00 the previous UTC date to 22:59:59.999 on the
 * date itself, which is exactly the shift that makes a UTC-anchored close wrong.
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
 * This is the scheduler's notion of "the anchor that has gone by". Returning the anchor rather than a
 * boolean is what lets a pass recovering after an outage know which day it is accountable for.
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
