const LAGOS_UTC_OFFSET_MINUTES = 60;

const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 24 * 60 * 60_000;

function toLagos(instant: Date): Date {
  return new Date(instant.getTime() + LAGOS_UTC_OFFSET_MINUTES * MS_PER_MINUTE);
}

function fromLagos(lagosWallClock: Date): Date {
  return new Date(lagosWallClock.getTime() - LAGOS_UTC_OFFSET_MINUTES * MS_PER_MINUTE);
}

export function startOfLagosDay(instant: Date): Date {
  const l = toLagos(instant);
  return fromLagos(
    new Date(Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate(), 0, 0, 0, 0)),
  );
}

export function startOfLagosWeek(instant: Date): Date {
  const dayStart = startOfLagosDay(instant);
  const l = toLagos(dayStart);
  const isoDayIndex = (l.getUTCDay() + 6) % 7;
  return new Date(dayStart.getTime() - isoDayIndex * MS_PER_DAY);
}

export function startOfLagosMonth(instant: Date): Date {
  const l = toLagos(instant);
  return fromLagos(new Date(Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), 1, 0, 0, 0, 0)));
}

export function startOfPreviousLagosMonth(instant: Date): Date {
  const l = toLagos(instant);
  return fromLagos(new Date(Date.UTC(l.getUTCFullYear(), l.getUTCMonth() - 1, 1, 0, 0, 0, 0)));
}

/**
 * The exclusive end of the current Lagos month.
 *
 * `namedPeriods().thisMonth.to` is `now`, because that window measures the month SO FAR. Deciding
 * whether a scheduled payment still falls inside the month needs the month's actual end, which is
 * a different instant, and conflating the two would drop every payment due later this month.
 */
export function startOfNextLagosMonth(instant: Date): Date {
  const l = toLagos(instant);
  return fromLagos(new Date(Date.UTC(l.getUTCFullYear(), l.getUTCMonth() + 1, 1, 0, 0, 0, 0)));
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

export function lagosDateString(instant: Date): string {
  const l = toLagos(instant);
  const y = l.getUTCFullYear();
  const m = String(l.getUTCMonth() + 1).padStart(2, "0");
  const d = String(l.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function lagosHumanTimestamp(instant: Date): string {
  const l = toLagos(instant);
  const weekday = WEEKDAYS[l.getUTCDay()];
  const month = MONTHS[l.getUTCMonth()];
  const hh = String(l.getUTCHours()).padStart(2, "0");
  const mm = String(l.getUTCMinutes()).padStart(2, "0");
  return `${weekday}, ${l.getUTCDate()} ${month} ${l.getUTCFullYear()} at ${hh}:${mm} (WAT)`;
}

/**
 * Just the time of day, in Lagos wall-clock: "14:35 (WAT)".
 *
 * `lagosHumanTimestamp` already renders a full sentence, which is right for "you set this up on
 * Tuesday, 4 March at 14:35" but wrong beside a column of dates — it repeats the date the line has
 * already given. This is the other half, for lists where the date is its own field.
 *
 * The zone is spelled out because a customer reading "14:35" wants to know it is their own clock and
 * not the server's.
 */
export function lagosTimeOfDay(instant: Date): string {
  const l = toLagos(instant);
  const hh = String(l.getUTCHours()).padStart(2, "0");
  const mm = String(l.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm} (WAT)`;
}

export function lagosMonthName(instant: Date): string {
  const l = toLagos(instant);
  return `${MONTHS[l.getUTCMonth()]} ${l.getUTCFullYear()}`;
}

export interface PeriodWindow {
  label: string;
  from: Date;
  to: Date;
}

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
    last7Days: { label: "the last 7 days", from: new Date(now.getTime() - 7 * MS_PER_DAY), to: now },
    last30Days: {
      label: "the last 30 days",
      from: new Date(now.getTime() - 30 * MS_PER_DAY),
      to: now,
    },
  };
}
