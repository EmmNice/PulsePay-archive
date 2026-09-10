/**
 * The rules of a vault auto-fund schedule: cadence, timing, and occurrence identity.
 *
 * ## Why this file has no imports
 *
 * Every function here is pure. No database, no clock of its own — `now` is always a parameter. That
 * is what makes "does a monthly schedule on the 28th of February land where I think it does" a test
 * that runs in a millisecond instead of a fixture that needs Postgres, and it is copied straight
 * from `subscriptions/policy.ts`, which earned the arrangement: the bug that engine had was in
 * `advanceDueDate`, and it was found by a unit test.
 *
 * ## The timezone decision, which is the one thing here worth arguing about
 *
 * A customer setting "09:00 every Monday" means nine in the morning where they are. PulsePay's
 * customers are in Nigeria, which is **WAT, UTC+01:00, with no daylight saving and no history of
 * it**. So the wall-clock time is stored offset-free (`executionHour`, `executionMinute`) and
 * resolved to a UTC instant by subtracting a constant hour.
 *
 * A fixed offset is normally the wrong way to do timezones and it is the right way here, for one
 * specific reason: the failure mode of a fixed offset is that it breaks when the offset changes, and
 * this one does not change. What a DST zone would need instead is the zone NAME stored alongside the
 * time and an IANA database consulted per occurrence — because "09:00 local" is a different instant
 * in July than in January, and a schedule that silently shifted by an hour twice a year would debit
 * at 08:00 half the time with no explanation available to anyone.
 *
 * If PulsePay ever schedules for a customer outside WAT, this is the file that must change first,
 * and `LAGOS_UTC_OFFSET_MINUTES` is deliberately a named constant rather than an inline `60` so the
 * grep finds every place that assumed it.
 *
 * The two existing wall-clock crons (`scheduleDailyAt2AM`, `scheduleAt2359` in routes.ts) use the
 * server's LOCAL time instead, which drifts with the host's configuration and resets its phase on
 * every deploy. That is a worse arrangement and this deliberately does not copy it.
 */

/** WAT. Fixed, because Nigeria does not observe daylight saving — see the module docblock. */
export const LAGOS_UTC_OFFSET_MINUTES = 60;

export type AutoFundFrequency = "daily" | "weekly" | "monthly";

export const AUTOFUND_ACTIVE = "active" as const;
export const AUTOFUND_PAUSED = "paused" as const;
export const AUTOFUND_CANCELLED = "cancelled" as const;
export type AutoFundStatus =
  | typeof AUTOFUND_ACTIVE
  | typeof AUTOFUND_PAUSED
  | typeof AUTOFUND_CANCELLED;

export const OCCURRENCE_FUNDED = "funded" as const;
export const OCCURRENCE_INSUFFICIENT = "insufficient_funds" as const;
export const OCCURRENCE_SKIPPED = "skipped" as const;
export type OccurrenceStatus =
  | typeof OCCURRENCE_FUNDED
  | typeof OCCURRENCE_INSUFFICIENT
  | typeof OCCURRENCE_SKIPPED;

/**
 * Why an occurrence moved nothing and will not be retried.
 *
 * Recorded rather than inferred. "The schedule stopped firing" is indistinguishable from "the worker
 * is broken" unless the reason is written down at the moment the decision was made.
 */
export type SkipReason =
  | "vault_cancelled"
  | "vault_completed"
  | "schedule_inactive"
  | "past_end_date";

/**
 * The highest day-of-month a monthly schedule may use.
 *
 * 28, because February has 28 days in every year including leap years, so a schedule created on any
 * day up to the 28th lands on that date in every month without a special case. The three ways to
 * handle the 29th, 30th and 31st are all bad for a DEBIT: skipping the month means the customer's
 * budget silently misses a contribution, clamping to the last day means the interval between debits
 * changes shape, and rolling into the next month moves money on a date the customer did not choose.
 *
 * The spec asked for 1–28 and this is why it is the right ask, not merely a simplification.
 */
export const MAX_MONTHLY_DAY = 28;

/** ISO day-of-week, matching `executionDay` for a weekly schedule. 1 = Monday … 7 = Sunday. */
export const ISO_MONDAY = 1;
export const ISO_SUNDAY = 7;

/**
 * How far behind schedule an occurrence may be and still run.
 *
 * A worker that has been down for two days comes back to schedules whose `nextRunAt` is long past.
 * Running them is right — the customer's budget did not stop mattering because a server restarted —
 * but running a WEEK of daily occurrences in one pass is not: seven debits landing at once is
 * indistinguishable from a bug to the person whose balance it empties.
 *
 * So an occurrence more than this far past due is skipped forward without moving money and without
 * an occurrence row. The catch-up limit is deliberately longer than any plausible deploy or restart
 * and shorter than a cadence, so an ordinary outage loses nothing and an extended one does not
 * produce a burst.
 */
export const MAX_CATCHUP_MS = 6 * 60 * 60 * 1000;

/**
 * ── ALL CALENDAR ARITHMETIC HAPPENS IN "LAGOS SPACE" ─────────────────────────
 *
 * An instant shifted forward by the offset, so that reading its UTC parts gives the Lagos
 * wall-clock parts. `getUTCDate()` on the result is the Lagos calendar day; `getUTCDay()` is the
 * Lagos weekday.
 *
 * ## The bug this exists to fix, which was real and shipped nowhere
 *
 * The first version attached the time to the UTC calendar day of the reference instant. For any hour
 * from 01:00 Lagos onwards that happens to be the same day, so daily/weekly/monthly at 09:00 all
 * worked and every test passed.
 *
 * At **00:00–00:59 Lagos** it is not the same day: midnight in Lagos is 23:00 UTC on the day BEFORE.
 * So `nextOccurrenceAfter` would add one UTC day, re-derive the day from UTC parts, and land back on
 * the instant it started from — returning the SAME instant for ever. A customer with a midnight
 * schedule would have `nextRunAt` frozen, so it would fund once and then silently never again.
 *
 * Worth noting what did NOT happen: it could not double-debit. The occurrence key is derived from the
 * scheduled instant, so every retry computed the same key and `vault_autofund_occurrence_once`
 * rejected it. The idempotency constraint contained a date bug into a stuck schedule instead of
 * duplicated money, which is the whole reason it is a database constraint and not a code check.
 *
 * Found by `a cadence can never resolve to an invalid date` in this feature's own suite, on its
 * second run, from an assertion that merely said the next occurrence must be later than the first.
 */
function toLagosSpace(d: Date): Date {
  return new Date(d.getTime() + LAGOS_UTC_OFFSET_MINUTES * 60 * 1000);
}

/**
 * Attach a Lagos wall-clock time to a Lagos-space calendar day, and return the real UTC instant.
 *
 * `day` MUST already be in Lagos space — every caller here passes something derived from
 * `toLagosSpace`. Mixing the two spaces is precisely the mistake described above, so the parameter is
 * named for it.
 */
function slotOn(dayInLagosSpace: Date, hour: number, minute: number): Date {
  return new Date(
    Date.UTC(
      dayInLagosSpace.getUTCFullYear(),
      dayInLagosSpace.getUTCMonth(),
      dayInLagosSpace.getUTCDate(),
      hour,
      minute,
      0,
      0,
    ) - LAGOS_UTC_OFFSET_MINUTES * 60 * 1000,
  );
}

/**
 * ISO day-of-week (1=Mon…7=Sun) of a Lagos-space date.
 *
 * `getUTCDay()` is 0=Sun, which is the off-by-one. The input being in Lagos space is what makes this
 * the day the CUSTOMER means — a Sunday-at-00:30 schedule is on Sunday for them even though the
 * instant is Saturday in UTC.
 */
function isoDayOfWeek(dayInLagosSpace: Date): number {
  const js = dayInLagosSpace.getUTCDay();
  return js === 0 ? ISO_SUNDAY : js;
}

export interface Cadence {
  frequency: AutoFundFrequency;
  /** NULL/undefined for daily; 1–7 weekly; 1–28 monthly. */
  executionDay?: number | null;
  executionHour: number;
  /**
   * Minutes past the hour. Optional, defaulting to 0 — the same default the
   * `execution_minute` column carries, so "omitted" means one thing everywhere.
   *
   * It was required, and that was a hazard rather than a safeguard: `Date.UTC(y, m, d, 9,
   * undefined)` is `NaN`, so a caller who omitted it got an Invalid Date back instead of an
   * error. Assigned to `nextRunAt` that becomes a NOT NULL timestamp insert failing somewhere
   * unrelated, with nothing pointing at the missing field. Found by a test in this feature's own
   * suite that omitted it.
   *
   * So the default is now stated in one place (`resolveMinute`) and the invalid-date path is gone.
   * `validateCadence` still REJECTS a minute that was sent and is out of range — a defined default
   * for an absent value is not the same as accepting a wrong one.
   */
  executionMinute?: number | null;
}

/**
 * The minute a cadence runs at, with the column's default applied.
 *
 * Non-integers and out-of-range values collapse to 0 rather than propagating into `Date.UTC` as
 * `NaN`. That is not a silent fallback covering for a bad request — `validateCadence` rejects those
 * with a message before a row is ever written — it is the last line of defence for a value read back
 * from a database column that is `NOT NULL DEFAULT 0`, where the only way to be out of range is a
 * manual UPDATE that also bypassed `vault_autofund_time_in_range`.
 */
function resolveMinute(minute: number | null | undefined): number {
  if (typeof minute !== "number" || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    return 0;
  }
  return minute;
}

/**
 * Same treatment for the hour, and for the same reason.
 *
 * An hour is genuinely required — there is no sensible default for "when should this debit happen" —
 * so an unusable one throws rather than quietly becoming midnight. A schedule that silently moved
 * itself to 00:00 would debit at a time the customer never chose, which is worse than a loud failure
 * on a path that cannot be reached without a corrupted row.
 */
function resolveHour(hour: number | null | undefined): number {
  if (typeof hour !== "number" || !Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new Error(
      `Auto-fund cadence has an unusable execution hour (${String(hour)}). ` +
        `The column is NOT NULL and CHECK-constrained to 0–23, so this row was written outside the API.`,
    );
  }
  return hour;
}

/**
 * The first occurrence at or after `from`.
 *
 * Used at creation time, and again after an edit — a schedule whose amount or cadence changed needs
 * its next instant recomputed from the new cadence, and must not inherit a `nextRunAt` that belonged
 * to the old one.
 *
 * Returns an instant that is strictly in the future relative to `from` when `from` already sits
 * exactly on a valid slot, so creating a schedule at 09:00 on Monday for "Mondays at 09:00" does not
 * fire immediately for a slot the customer has effectively already passed.
 */
export function firstOccurrenceAtOrAfter(cadence: Cadence, from: Date): Date {
  const { frequency, executionDay } = cadence;
  const executionHour = resolveHour(cadence.executionHour);
  const executionMinute = resolveMinute(cadence.executionMinute);

  /* Every calendar decision below is made on the Lagos calendar — see `toLagosSpace`. */
  const fromL = toLagosSpace(from);

  if (frequency === "daily") {
    const today = slotOn(fromL, executionHour, executionMinute);
    if (today > from) return today;
    return slotOn(addUtcDays(fromL, 1), executionHour, executionMinute);
  }

  if (frequency === "weekly") {
    const target = executionDay ?? ISO_MONDAY;
    /*
     * Walk forward day by day rather than computing an offset. Up to eight iterations, and it is
     * correct without a modulo that has to reason about "today is already the target day but the
     * time has passed" — the case an offset calculation gets wrong.
     */
    for (let i = 0; i <= 7; i++) {
      const day = addUtcDays(fromL, i);
      if (isoDayOfWeek(day) !== target) continue;
      const candidate = slotOn(day, executionHour, executionMinute);
      if (candidate > from) return candidate;
    }
    // Only reachable when the target day is today and its time has passed: next week.
    return slotOn(addUtcDays(fromL, 7), executionHour, executionMinute);
  }

  // Monthly.
  const target = clampMonthlyDay(executionDay ?? 1);
  for (let i = 0; i <= 2; i++) {
    const month = addUtcMonths(fromL, i);
    const day = new Date(
      Date.UTC(month.getUTCFullYear(), month.getUTCMonth(), target, 0, 0, 0, 0),
    );
    const candidate = slotOn(day, executionHour, executionMinute);
    if (candidate > from) return candidate;
  }
  /*
   * Unreachable: two months forward from any instant always contains the target day, because the
   * target is capped at 28. Throwing rather than returning `from` is deliberate — the equivalent
   * silent fallthrough in `subscriptions/policy.ts` returned the same date and produced a repeating
   * debit, and that file's docblock records it.
   */
  throw new Error(
    `firstOccurrenceAtOrAfter: no monthly slot found within two months for day ${target}`,
  );
}

/**
 * The occurrence after `current`.
 *
 * Advances from the SCHEDULED instant, not from "now". A worker that ran an occurrence four hours
 * late must still put the next one on the customer's chosen slot, or a schedule drifts later every
 * time the system is briefly busy — which is how a 09:00 weekly debit ends up at 14:00 by March.
 */
export function nextOccurrenceAfter(cadence: Cadence, current: Date): Date {
  const { frequency, executionDay } = cadence;
  const executionHour = resolveHour(cadence.executionHour);
  const executionMinute = resolveMinute(cadence.executionMinute);

  /* Lagos space, for the reason in `toLagosSpace` — a midnight schedule froze without it. */
  const currentL = toLagosSpace(current);

  if (frequency === "daily") {
    return slotOn(addUtcDays(currentL, 1), executionHour, executionMinute);
  }
  if (frequency === "weekly") {
    return slotOn(addUtcDays(currentL, 7), executionHour, executionMinute);
  }
  const target = clampMonthlyDay(executionDay ?? 1);
  const month = addUtcMonths(currentL, 1);
  const day = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth(), target, 0, 0, 0, 0));
  return slotOn(day, executionHour, executionMinute);
}

/** Whole days, in UTC, with no local-time or DST involvement. */
function addUtcDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * 24 * 60 * 60 * 1000);
}

/**
 * Whole months, anchored to day 1 so the month arithmetic cannot overflow.
 *
 * `setUTCMonth` on the 31st rolls into the following month, which is the classic date bug. Anchoring
 * to the 1st and letting the caller attach the target day avoids it entirely, and is safe here
 * because the target is capped at 28.
 */
function addUtcMonths(d: Date, months: number): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1, 0, 0, 0, 0));
}

/** Days above 28 do not exist in February — see `MAX_MONTHLY_DAY`. */
function clampMonthlyDay(day: number): number {
  if (!Number.isInteger(day) || day < 1) return 1;
  return Math.min(day, MAX_MONTHLY_DAY);
}

/**
 * The deterministic identity of one occurrence: `YYYYMMDDTHHmm` of the scheduled UTC instant.
 *
 * ## Why this shape
 *
 * It has to be recomputable by a process that has lost all memory of the previous attempt, from
 * nothing but the schedule row and the instant it was due. A counter would need to be read and
 * incremented — two steps that can interleave — and a random value would be a different key on the
 * retry, which is the opposite of what is wanted.
 *
 * Minute precision, not day: a daily schedule has one slot per day so a date would do, but a future
 * twice-daily cadence would collide, and a key format that silently starts colliding is a
 * double-debit rather than an error. `subscriptions/policy.ts` uses `YYYY-MM-DD` for the same job and
 * gets away with it because its cadences are all at least daily.
 *
 * The separator is `T` and the parts are unpunctuated so the key is safe in a reference string,
 * a URL and a log line without escaping.
 */
export function occurrenceKeyFor(scheduledFor: Date): string {
  const p = (n: number, width = 2) => String(n).padStart(width, "0");
  return (
    `${p(scheduledFor.getUTCFullYear(), 4)}${p(scheduledFor.getUTCMonth() + 1)}` +
    `${p(scheduledFor.getUTCDate())}T${p(scheduledFor.getUTCHours())}${p(scheduledFor.getUTCMinutes())}`
  );
}

/**
 * The ledger reference for an auto-fund debit.
 *
 * Deterministic and derived, exactly like `transferRefundReference` in storage.ts — random
 * references are for DISPLAY (`publicReference.ts`), derived ones are for idempotency. The
 * `VAULT-AF-` prefix is what `uniq_vault_autofund_ref` indexes, so it is load-bearing: changing it
 * silently removes the ledger-side duplicate guard for every new row.
 */
export function autoFundReference(scheduleId: number, occurrenceKey: string): string {
  return `VAULT-AF-${scheduleId}-${occurrenceKey}`;
}

/** Notification and email dedupe key. One per occurrence, so a retry cannot notify twice. */
export function autoFundDedupeKey(scheduleId: number, occurrenceKey: string, kind: string): string {
  return `vault-autofund:${kind}:${scheduleId}:${occurrenceKey}`;
}

/**
 * Whether an occurrence that came due at `scheduledFor` may still run at `now`.
 *
 * See `MAX_CATCHUP_MS`. A long outage skips forward rather than firing a burst of debits.
 */
export function isWithinCatchupWindow(scheduledFor: Date, now: Date): boolean {
  return now.getTime() - scheduledFor.getTime() <= MAX_CATCHUP_MS;
}

/**
 * Whether the schedule has run past its end date.
 *
 * Compared against the SCHEDULED instant rather than `now`, so an occurrence that was due before the
 * end date still runs even if the worker picks it up afterwards. The customer asked for funding up
 * to a date; a late worker is not a reason to drop the last contribution.
 */
export function isPastEndDate(endDate: Date | null | undefined, scheduledFor: Date): boolean {
  if (!endDate) return false;
  return scheduledFor.getTime() > endDate.getTime();
}

export interface CadenceInput {
  frequency: string;
  executionDay?: number | null;
  executionHour?: number | null;
  executionMinute?: number | null;
}

/**
 * A cadence that has been through the validator: hour and minute are definitely numbers.
 *
 * Narrower than `Cadence` on purpose. `Cadence` accepts a missing minute because a row read back
 * from the database may carry one and the default is defined; a cadence that has just been VALIDATED
 * has no such excuse, and callers writing it into a NOT NULL column should not have to re-apply the
 * default themselves. `tsc` caught this — the insert refused `number | null | undefined` — and the
 * fix belongs here rather than as a `?? 0` at each call site, because the second call site is where
 * one of them gets forgotten.
 */
export interface ResolvedCadence extends Cadence {
  executionHour: number;
  executionMinute: number;
}

export type CadenceValidation =
  | { ok: true; cadence: ResolvedCadence }
  | { ok: false; message: string };

/**
 * Validate a cadence from an untrusted request body.
 *
 * Returns a message rather than throwing, because every one of these is a 400 the customer needs to
 * read. The database CHECK constraints say the same things; this exists so the customer gets a
 * sentence instead of a constraint-violation 500, and the constraints exist so a path that forgets
 * to call this cannot write a row that stops firing in February.
 */
export function validateCadence(input: CadenceInput): CadenceValidation {
  const { frequency } = input;
  if (frequency !== "daily" && frequency !== "weekly" && frequency !== "monthly") {
    return { ok: false, message: "Frequency must be daily, weekly or monthly." };
  }

  const hour = input.executionHour;
  const minute = input.executionMinute ?? 0;
  if (!Number.isInteger(hour) || hour === null || hour === undefined || hour < 0 || hour > 23) {
    return { ok: false, message: "Choose an hour between 0 and 23." };
  }
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
    return { ok: false, message: "Choose a minute between 0 and 59." };
  }

  if (frequency === "daily") {
    /*
     * Rejected rather than ignored. A caller that sent a day with a daily frequency has
     * misunderstood something, and silently dropping it would confirm a schedule that is not the one
     * they asked for.
     */
    if (input.executionDay !== null && input.executionDay !== undefined) {
      return { ok: false, message: "A daily schedule does not take a day." };
    }
    return { ok: true, cadence: { frequency, executionHour: hour, executionMinute: minute } };
  }

  const day = input.executionDay;
  if (!Number.isInteger(day) || day === null || day === undefined) {
    return {
      ok: false,
      message:
        frequency === "weekly"
          ? "Choose a day of the week."
          : "Choose a day of the month.",
    };
  }
  if (frequency === "weekly" && (day < ISO_MONDAY || day > ISO_SUNDAY)) {
    return { ok: false, message: "Day of the week must be 1 (Monday) to 7 (Sunday)." };
  }
  if (frequency === "monthly" && (day < 1 || day > MAX_MONTHLY_DAY)) {
    return {
      ok: false,
      /*
       * Says WHY, because "1 to 28" looks arbitrary and a customer who wanted the 30th will
       * otherwise assume it is a bug rather than a decision.
       */
      message: `Day of the month must be 1 to ${MAX_MONTHLY_DAY}, so the date exists in every month.`,
    };
  }

  return {
    ok: true,
    cadence: { frequency, executionDay: day, executionHour: hour, executionMinute: minute },
  };
}
