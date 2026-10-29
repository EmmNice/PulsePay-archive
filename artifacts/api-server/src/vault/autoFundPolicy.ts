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

export type SkipReason =
  | "vault_cancelled"
  | "vault_completed"
  | "schedule_inactive"
  | "past_end_date";

export const MAX_MONTHLY_DAY = 28;

/**
 * Auto Fund is offered on LOCKED vaults only.
 *
 * A Flexible vault can be emptied at any time with no penalty, so a standing instruction to keep
 * moving money into it is a product the owner chose not to offer. Enforced at the one place a
 * schedule is created (`createAutoFundSchedule`), so the Vault screen, Fin and any old app build all
 * meet the same rule.
 *
 * Schedules that were already set up on a Flexible vault before this rule are left running and stay
 * manageable — pause, resume, edit and cancel all still work. Only starting a NEW one is refused.
 */
export function vaultAcceptsNewAutoFund(vault: { isLocked: boolean | null | undefined }): boolean {
  return vault.isLocked === true;
}

export const FLEXIBLE_VAULT_AUTOFUND_MESSAGE =
  "Automatic funding is only available on locked vaults. You can still deposit into this vault any time.";

export const ISO_MONDAY = 1;
export const ISO_SUNDAY = 7;

export const MAX_CATCHUP_MS = 6 * 60 * 60 * 1000;

function toLagosSpace(d: Date): Date {
  return new Date(d.getTime() + LAGOS_UTC_OFFSET_MINUTES * 60 * 1000);
}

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

function isoDayOfWeek(dayInLagosSpace: Date): number {
  const js = dayInLagosSpace.getUTCDay();
  return js === 0 ? ISO_SUNDAY : js;
}

export interface Cadence {
  frequency: AutoFundFrequency;
  executionDay?: number | null;
  executionHour: number;
  executionMinute?: number | null;
}

function resolveMinute(minute: number | null | undefined): number {
  if (typeof minute !== "number" || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    return 0;
  }
  return minute;
}

function resolveHour(hour: number | null | undefined): number {
  if (typeof hour !== "number" || !Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new Error(
      `Auto-fund cadence has an unusable execution hour (${String(hour)}). ` +
        `The column is NOT NULL and CHECK-constrained to 0–23, so this row was written outside the API.`,
    );
  }
  return hour;
}

export function firstOccurrenceAtOrAfter(cadence: Cadence, from: Date): Date {
  const { frequency, executionDay } = cadence;
  const executionHour = resolveHour(cadence.executionHour);
  const executionMinute = resolveMinute(cadence.executionMinute);

  const fromL = toLagosSpace(from);

  if (frequency === "daily") {
    const today = slotOn(fromL, executionHour, executionMinute);
    if (today > from) return today;
    return slotOn(addUtcDays(fromL, 1), executionHour, executionMinute);
  }

  if (frequency === "weekly") {
    const target = executionDay ?? ISO_MONDAY;
    for (let i = 0; i <= 7; i++) {
      const day = addUtcDays(fromL, i);
      if (isoDayOfWeek(day) !== target) continue;
      const candidate = slotOn(day, executionHour, executionMinute);
      if (candidate > from) return candidate;
    }
    return slotOn(addUtcDays(fromL, 7), executionHour, executionMinute);
  }

  const target = clampMonthlyDay(executionDay ?? 1);
  for (let i = 0; i <= 2; i++) {
    const month = addUtcMonths(fromL, i);
    const day = monthlyDayIn(month, target);
    const candidate = slotOn(day, executionHour, executionMinute);
    if (candidate > from) return candidate;
  }
  throw new Error(
    `firstOccurrenceAtOrAfter: no monthly slot found within two months for day ${target}`,
  );
}

export function nextOccurrenceAfter(cadence: Cadence, current: Date): Date {
  const { frequency, executionDay } = cadence;
  const executionHour = resolveHour(cadence.executionHour);
  const executionMinute = resolveMinute(cadence.executionMinute);

  const currentL = toLagosSpace(current);

  if (frequency === "daily") {
    return slotOn(addUtcDays(currentL, 1), executionHour, executionMinute);
  }
  if (frequency === "weekly") {
    return slotOn(addUtcDays(currentL, 7), executionHour, executionMinute);
  }
  const target = clampMonthlyDay(executionDay ?? 1);
  const month = addUtcMonths(currentL, 1);
  return slotOn(monthlyDayIn(month, target), executionHour, executionMinute);
}

function addUtcDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * 24 * 60 * 60 * 1000);
}

function addUtcMonths(d: Date, months: number): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1, 0, 0, 0, 0));
}

/**
 * Day 1 to 31. Vault auto-fund only ever stores 1 to 28 (validated against MAX_MONTHLY_DAY);
 * scheduled transfers may store 29 to 31, which `monthlyDayIn` moves to a short month's last day.
 */
function clampMonthlyDay(day: number): number {
  if (!Number.isInteger(day) || day < 1) return 1;
  return Math.min(day, 31);
}

/** Day `target` of `month`, or the month's last day when it is shorter (the 31st in February is the 28th or 29th). */
function monthlyDayIn(month: Date, target: number): Date {
  const y = month.getUTCFullYear();
  const m = month.getUTCMonth();
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(target, lastDay), 0, 0, 0, 0));
}

export function occurrenceKeyFor(scheduledFor: Date): string {
  const p = (n: number, width = 2) => String(n).padStart(width, "0");
  return (
    `${p(scheduledFor.getUTCFullYear(), 4)}${p(scheduledFor.getUTCMonth() + 1)}` +
    `${p(scheduledFor.getUTCDate())}T${p(scheduledFor.getUTCHours())}${p(scheduledFor.getUTCMinutes())}`
  );
}

export function autoFundReference(scheduleId: number, occurrenceKey: string): string {
  return `VAULT-AF-${scheduleId}-${occurrenceKey}`;
}

export function autoFundDedupeKey(scheduleId: number, occurrenceKey: string, kind: string): string {
  return `vault-autofund:${kind}:${scheduleId}:${occurrenceKey}`;
}

export function isWithinCatchupWindow(scheduledFor: Date, now: Date): boolean {
  return now.getTime() - scheduledFor.getTime() <= MAX_CATCHUP_MS;
}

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

export interface ResolvedCadence extends Cadence {
  executionHour: number;
  executionMinute: number;
}

export type CadenceValidation =
  | { ok: true; cadence: ResolvedCadence }
  | { ok: false; message: string };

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
      message: `Day of the month must be 1 to ${MAX_MONTHLY_DAY}, so the date exists in every month.`,
    };
  }

  return {
    ok: true,
    cadence: { frequency, executionDay: day, executionHour: hour, executionMinute: minute },
  };
}
