import {
  firstOccurrenceAtOrAfter,
  LAGOS_UTC_OFFSET_MINUTES,
  nextOccurrenceAfter,
  occurrenceKeyFor,
  type Cadence,
} from "../vault/autoFundPolicy";

/**
 * Scheduled transfers: what a schedule may be, and when it runs next. Pure, so it is tested
 * without a database.
 *
 * Times are Lagos wall-clock: a customer who picks "the 25th at 9am" means 9am in Nigeria.
 * Monthly schedules may use any day; in a shorter month they run on its last day, as banks do
 * (the 31st runs on 30 April and 28 February). A yearly 29 February runs on 28 February in other years.
 */
export type ScheduleFrequency = "once" | "daily" | "weekly" | "monthly" | "yearly";
export const SCHEDULE_FREQUENCIES: readonly ScheduleFrequency[] = ["once", "daily", "weekly", "monthly", "yearly"];

export type ScheduleStatus = "active" | "paused" | "cancelled" | "completed";

export const MIN_SCHEDULED_AMOUNT = 10;
/** How far ahead a first payment may be set. */
export const MAX_LEAD_DAYS = 366;
export const DEFAULT_EXECUTION_HOUR = 9;
/** A payment that failed for lack of funds is tried once more after this long. */
export const RETRY_AFTER_MS = 3 * 60 * 60 * 1000;
/** A run more than this late (the server was down) is skipped rather than paid late. */
export const MAX_LATENESS_MS = 12 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
const OFFSET_MS = LAGOS_UTC_OFFSET_MINUTES * 60 * 1000;

/** A YYYY-MM-DD date at `hour`:00 Lagos time, as an instant. Null if the date is not real. */
export function lagosInstant(date: string, hour: number, minute = 0): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date ?? "");
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const utc = Date.UTC(y, mo - 1, d, hour, minute, 0, 0) - OFFSET_MS;
  const check = new Date(utc + OFFSET_MS);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  return new Date(utc);
}

/** ISO weekday (1 = Monday … 7 = Sunday) and day of month of a YYYY-MM-DD date. */
function dayParts(date: string): { isoWeekday: number; dayOfMonth: number } {
  const [y, mo, d] = date.split("-").map(Number);
  const js = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
  return { isoWeekday: js === 0 ? 7 : js, dayOfMonth: d };
}

export interface ScheduleInput {
  amount: unknown;
  frequency: unknown;
  startDate: unknown;
  endDate?: unknown;
  executionHour?: unknown;
  executionMinute?: unknown;
}

export interface ResolvedSchedule {
  amount: number;
  frequency: ScheduleFrequency;
  startDate: string;
  endDate: string | null;
  executionHour: number;
  executionMinute: number;
  executionDay: number | null;
  firstRunAt: Date;
}

export type ScheduleValidation = { ok: true; schedule: ResolvedSchedule } | { ok: false; message: string };

type CadenceFields = Pick<ResolvedSchedule, "frequency" | "executionDay" | "executionHour"> & { executionMinute?: number | null };

/** Daily, weekly and monthly use the vault auto-fund cadence; once and yearly are handled here. */
export function cadenceOf(s: CadenceFields): Cadence | null {
  if (s.frequency === "once" || s.frequency === "yearly") return null;
  return {
    frequency: s.frequency,
    executionDay: s.frequency === "daily" ? null : s.executionDay,
    executionHour: s.executionHour,
    executionMinute: s.executionMinute ?? 0,
  };
}

/**
 * The same month and day a year later, at the same Lagos time. `day` is the day the schedule was set
 * for, so a 29 February schedule runs on 28 February in ordinary years and on the 29th in leap years.
 */
function nextYearly(scheduledFor: Date, hour: number, minute: number, day?: number | null): Date {
  const l = new Date(scheduledFor.getTime() + OFFSET_MS);
  const y = l.getUTCFullYear() + 1;
  const mo = l.getUTCMonth();
  const lastDay = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  const d = Math.min(day ?? l.getUTCDate(), lastDay);
  const ymd = `${y}-${String(mo + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  return lagosInstant(ymd, hour, minute)!;
}

export function validateSchedule(input: ScheduleInput, now: Date): ScheduleValidation {
  const amount = typeof input.amount === "number" ? input.amount : Number(String(input.amount ?? "").replace(/,/g, ""));
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, message: "Enter an amount." };
  if (Math.round(amount * 100) !== amount * 100) return { ok: false, message: "Use at most two decimal places." };
  if (amount < MIN_SCHEDULED_AMOUNT) return { ok: false, message: `The minimum is ₦${MIN_SCHEDULED_AMOUNT}.` };

  const frequency = String(input.frequency ?? "") as ScheduleFrequency;
  if (!SCHEDULE_FREQUENCIES.includes(frequency)) {
    return { ok: false, message: "Choose once, daily, weekly, monthly or yearly." };
  }

  const hour = input.executionHour === undefined || input.executionHour === null ? DEFAULT_EXECUTION_HOUR : Number(input.executionHour);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return { ok: false, message: "Choose an hour between 0 and 23." };
  const minute = input.executionMinute === undefined || input.executionMinute === null ? 0 : Number(input.executionMinute);
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return { ok: false, message: "Choose a minute between 0 and 59." };

  const startDate = String(input.startDate ?? "");
  const startAt = lagosInstant(startDate, 0);
  if (!startAt) return { ok: false, message: "Choose a valid start date." };
  if (startAt.getTime() - now.getTime() > MAX_LEAD_DAYS * DAY_MS) {
    return { ok: false, message: "The first payment must be within a year." };
  }

  let endDate: string | null = null;
  if (input.endDate !== undefined && input.endDate !== null && input.endDate !== "") {
    if (frequency === "once") return { ok: false, message: "A one-off payment has no end date." };
    endDate = String(input.endDate);
    const endAt = lagosInstant(endDate, 23);
    if (!endAt) return { ok: false, message: "Choose a valid end date." };
    if (endAt.getTime() < startAt.getTime()) return { ok: false, message: "The end date must be after the start date." };
  }

  const parts = dayParts(startDate);
  let executionDay: number | null = null;
  if (frequency === "weekly") executionDay = parts.isoWeekday;
  if (frequency === "monthly") executionDay = parts.dayOfMonth;
  // Remembered so a yearly 29 February returns to the 29th in leap years.
  if (frequency === "yearly") executionDay = parts.dayOfMonth;

  let firstRunAt: Date;
  if (frequency === "once" || frequency === "yearly") {
    firstRunAt = lagosInstant(startDate, hour, minute)!;
    if (firstRunAt.getTime() <= now.getTime()) {
      if (frequency === "once") return { ok: false, message: "Choose a date and time in the future." };
      firstRunAt = nextYearly(firstRunAt, hour, minute, executionDay);
    }
  } else {
    const cadence = cadenceOf({ frequency, executionDay, executionHour: hour, executionMinute: minute })!;
    // The first slot on or after the start date that is still in the future.
    const from = new Date(Math.max(now.getTime(), startAt.getTime() - 1));
    firstRunAt = firstOccurrenceAtOrAfter(cadence, from);
    if (endDate && firstRunAt.getTime() > lagosInstant(endDate, 23)!.getTime()) {
      return { ok: false, message: "No payment falls between the start and end dates." };
    }
  }

  if (frequency === "yearly" && endDate && firstRunAt.getTime() > lagosInstant(endDate, 23)!.getTime()) {
    return { ok: false, message: "No payment falls between the start and end dates." };
  }

  return { ok: true, schedule: { amount, frequency, startDate, endDate, executionHour: hour, executionMinute: minute, executionDay, firstRunAt } };
}

/**
 * When the schedule runs after the occurrence at `scheduledFor`, or null when it has finished:
 * a one-off is done after its run, and a recurring schedule stops after its end date.
 */
export function nextRunAfter(
  s: Pick<ResolvedSchedule, "frequency" | "executionDay" | "executionHour" | "endDate"> & { executionMinute?: number | null },
  scheduledFor: Date,
): Date | null {
  if (s.frequency === "once") return null;
  let next: Date;
  if (s.frequency === "yearly") {
    next = nextYearly(scheduledFor, s.executionHour, s.executionMinute ?? 0, s.executionDay);
  } else {
    next = nextOccurrenceAfter(cadenceOf(s)!, scheduledFor);
  }
  if (s.endDate) {
    const endAt = lagosInstant(s.endDate, 23);
    if (endAt && next.getTime() > endAt.getTime()) return null;
  }
  return next;
}

export { occurrenceKeyFor };

export function scheduledTransferReference(scheduleId: number, occurrenceKey: string): string {
  return `SCHED-${scheduleId}-${occurrenceKey}`;
}

/** What the runner does with a failed attempt. */
export type FailureKind = "insufficient_funds" | "limit" | "recipient" | "account" | "error";

export function classifyFailure(err: unknown): FailureKind {
  const message = String((err as { message?: string })?.message ?? "");
  const name = String((err as { name?: string })?.name ?? "");
  if (message.startsWith("Insufficient")) return "insufficient_funds";
  if (name === "LimitExceededError" || (err as { rejection?: unknown })?.rejection) return "limit";
  if (message === "RECIPIENT_CAP_EXCEEDED" || message === "RECIPIENT_MISSING") return "recipient";
  if (message === "ACCOUNT_SUSPENDED" || message === "TRANSFERS_DISABLED") return "account";
  return "error";
}

/** A short line for the customer saying why a payment did not go. */
export function failureMessage(kind: FailureKind, detail?: string): string {
  switch (kind) {
    case "insufficient_funds":
      return "There was not enough money in your wallet.";
    case "limit":
      return detail || "It would have gone over one of your account limits.";
    case "recipient":
      return "The recipient's account could not receive it.";
    case "account":
      return "Transfers are not available on your account right now.";
    default:
      return "Something went wrong on our side.";
  }
}
