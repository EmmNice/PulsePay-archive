export type AutoFundFrequency = 'daily' | 'weekly' | 'monthly';
export type AutoFundStatus = 'active' | 'paused' | 'cancelled';

export interface RawAutoFundSchedule {
  id: number;
  vaultId: number;
  amountKobo: number;
  frequency: string;
  executionDay: number | null;
  executionHour: number;
  executionMinute: number;
  startDate: string;
  endDate: string | null;
  status: string;
  nextRunAt: string;
  lastRunAt: string | null;
  cancelledReason: string | null;
}

export interface RawStoppedAutoFund {
  amountKobo: number;
  frequency: string;
  executionDay: number | null;
  executionHour: number;
  executionMinute: number;
  cancelledReason: string | null;
  stoppedAt: string | null;
}

export interface RawAutoFundOccurrence {
  id: number;
  occurrenceKey: string;
  scheduledFor: string;
  amountKobo: number;
  status: string;
  skipReason: string | null;
  walletBalanceKobo: number | null;
}

export interface AutoFundSchedule {
  id: number;
  amount: number;
  frequency: AutoFundFrequency;
  executionDay: number | null;
  executionHour: number;
  executionMinute: number;
  status: AutoFundStatus;
  nextRunAt: Date | null;
  endDate: Date | null;
}

export type AutoFundStopReason =
  | 'vault_cancelled'
  | 'vault_completed'
  | 'past_end_date'
  | 'customer'
  | 'unknown';

export interface StoppedAutoFund {
  amount: number;
  frequency: AutoFundFrequency;
  executionDay: number | null;
  executionHour: number;
  executionMinute: number;
  reason: AutoFundStopReason;
  stoppedAt: Date | null;
}

export interface AutoFundOccurrence {
  id: number;
  amount: number;
  scheduledFor: Date | null;
  status: 'funded' | 'insufficient_funds' | 'skipped';
  skipReason: string | null;
  walletBalance: number | null;
}

function koboToNaira(kobo: number): number {
  return Math.round(kobo) / 100;
}

function toDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function toFrequency(value: string): AutoFundFrequency {
  return value === 'daily' || value === 'weekly' || value === 'monthly' ? value : 'monthly';
}

function toStatus(value: string): AutoFundStatus {
  return value === 'active' || value === 'paused' ? value : 'cancelled';
}

export function toAutoFundSchedule(raw: RawAutoFundSchedule | null): AutoFundSchedule | null {
  if (!raw) return null;
  return {
    id: raw.id,
    amount: koboToNaira(raw.amountKobo),
    frequency: toFrequency(raw.frequency),
    executionDay: raw.executionDay,
    executionHour: raw.executionHour,
    executionMinute: raw.executionMinute ?? 0,
    status: toStatus(raw.status),
    nextRunAt: toDate(raw.nextRunAt),
    endDate: toDate(raw.endDate),
  };
}

function toStopReason(value: string | null | undefined): AutoFundStopReason {
  switch (value) {
    case 'vault_cancelled':
    case 'vault_completed':
    case 'past_end_date':
    case 'customer':
      return value;
    default:
      return 'unknown';
  }
}

export function toStoppedAutoFund(raw: RawStoppedAutoFund | null | undefined): StoppedAutoFund | null {
  if (!raw) return null;
  return {
    amount: koboToNaira(raw.amountKobo),
    frequency: toFrequency(raw.frequency),
    executionDay: raw.executionDay,
    executionHour: raw.executionHour,
    executionMinute: raw.executionMinute ?? 0,
    reason: toStopReason(raw.cancelledReason),
    stoppedAt: toDate(raw.stoppedAt),
  };
}

export function stoppedReasonSentence(stopped: StoppedAutoFund): string {
  switch (stopped.reason) {
    case 'vault_cancelled':
      return 'We stopped this when the vault was withdrawn or closed. Nothing is moving into it now.';
    case 'vault_completed':
      return 'We stopped this once the vault reached its target. Nothing more is moving into it.';
    case 'past_end_date':
      return 'This reached the end date you set, so it finished. Nothing is moving into the vault now.';
    case 'customer':
      return 'You stopped this. Nothing is moving into the vault now.';
    default:
      return 'This is no longer running. Nothing is moving into the vault now.';
  }
}

export function stoppedCadenceSentence(
  stopped: StoppedAutoFund,
  formatMoney: (n: number) => string,
): string {
  const cadence = cadenceSentence(
    stopped.frequency,
    stopped.executionDay,
    stopped.executionHour,
    stopped.executionMinute,
  );
  return `Was moving ${formatMoney(stopped.amount)} ${cadence.charAt(0).toLowerCase()}${cadence.slice(1)}`;
}

export function toAutoFundOccurrences(raw: unknown): AutoFundOccurrence[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((r: RawAutoFundOccurrence) => ({
    id: r.id,
    amount: koboToNaira(r.amountKobo),
    scheduledFor: toDate(r.scheduledFor),
    status:
      r.status === 'funded' || r.status === 'insufficient_funds' ? r.status : 'skipped',
    skipReason: r.skipReason ?? null,
    walletBalance: typeof r.walletBalanceKobo === 'number' ? koboToNaira(r.walletBalanceKobo) : null,
  }));
}

export const WEEKDAYS = [
  { value: 1, short: 'Mon', long: 'Monday' },
  { value: 2, short: 'Tue', long: 'Tuesday' },
  { value: 3, short: 'Wed', long: 'Wednesday' },
  { value: 4, short: 'Thu', long: 'Thursday' },
  { value: 5, short: 'Fri', long: 'Friday' },
  { value: 6, short: 'Sat', long: 'Saturday' },
  { value: 7, short: 'Sun', long: 'Sunday' },
] as const;

export function ordinal(n: number): string {
  const rem100 = n % 100;
  if (rem100 >= 11 && rem100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

export function timeLabel(hour: number, minute = 0): string {
  const h = ((hour % 24) + 24) % 24;
  const suffix = h < 12 ? 'AM' : 'PM';
  const twelve = h % 12 === 0 ? 12 : h % 12;
  return `${twelve}:${String(minute).padStart(2, '0')} ${suffix}`;
}

export function cadenceSentence(
  frequency: AutoFundFrequency,
  executionDay: number | null,
  executionHour: number,
  executionMinute = 0,
): string {
  const at = `at ${timeLabel(executionHour, executionMinute)}`;
  if (frequency === 'daily') return `Every day ${at}`;
  if (frequency === 'weekly') {
    const day = WEEKDAYS.find((d) => d.value === executionDay)?.long ?? 'Monday';
    return `Every ${day} ${at}`;
  }
  return `The ${ordinal(executionDay ?? 1)} of each month ${at}`;
}

export function scheduleSentence(schedule: AutoFundSchedule, formatMoney: (n: number) => string): string {
  return `${formatMoney(schedule.amount)} · ${cadenceSentence(
    schedule.frequency,
    schedule.executionDay,
    schedule.executionHour,
    schedule.executionMinute,
  )}`;
}

export function occurrenceSentence(
  occurrence: AutoFundOccurrence,
  formatMoney: (n: number) => string,
): string {
  if (occurrence.status === 'funded') {
    return `${formatMoney(occurrence.amount)} moved into this vault.`;
  }
  if (occurrence.status === 'insufficient_funds') {
    const had = occurrence.walletBalance;
    return had === null
      ? `${formatMoney(occurrence.amount)} could not move — your wallet was short. Nothing was taken.`
      : `${formatMoney(occurrence.amount)} could not move — your wallet had ${formatMoney(had)}. Nothing was taken.`;
  }
  switch (occurrence.skipReason) {
    case 'vault_cancelled':
      return 'Skipped — this vault was closed.';
    case 'vault_completed':
      return 'Skipped — the vault had already reached its target.';
    case 'past_end_date':
      return 'Skipped — the schedule had reached its end date.';
    case 'schedule_inactive':
      return 'Skipped — the schedule was paused.';
    default:
      return 'Skipped. Nothing was taken.';
  }
}

export function occurrenceTone(occurrence: AutoFundOccurrence): 'positive' | 'warning' | 'muted' {
  if (occurrence.status === 'funded') return 'positive';
  if (occurrence.status === 'insufficient_funds') return 'warning';
  return 'muted';
}

export interface AutoFundDraft {
  amount: string;
  frequency: AutoFundFrequency;
  executionDay: number | null;
  executionHour: number;
  endDate: string | null;
}

export function toDateInput(d: Date | null): string | null {
  if (!d || Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

export type DraftCheck = { ok: true; amount: number } | { ok: false; message: string };

export function checkDraft(draft: AutoFundDraft, maxMonthlyDay: number): DraftCheck {
  const amount = Number.parseFloat(draft.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, message: 'Enter an amount greater than zero.' };
  }
  if (Math.round(amount * 100) !== Number((amount * 100).toFixed(4))) {
    return { ok: false, message: 'Amounts go down to kobo — two decimal places at most.' };
  }
  if (draft.frequency === 'weekly' && !draft.executionDay) {
    return { ok: false, message: 'Choose which day of the week.' };
  }
  if (draft.frequency === 'monthly') {
    if (!draft.executionDay) return { ok: false, message: 'Choose which day of the month.' };
    if (draft.executionDay > maxMonthlyDay) {
      return {
        ok: false,
        message: `Pick a day from 1 to ${maxMonthlyDay}, so the date exists in every month.`,
      };
    }
  }
  if (draft.endDate) {
    const end = new Date(`${draft.endDate}T23:59:59.000Z`);
    if (Number.isNaN(end.getTime())) {
      return { ok: false, message: 'That end date is not a real date.' };
    }
    if (end.getTime() <= Date.now()) {
      return { ok: false, message: 'An end date has to be in the future.' };
    }
  }
  return { ok: true, amount };
}

export function draftToBody(draft: AutoFundDraft, amount: number) {
  return {
    amount,
    frequency: draft.frequency,
    executionDay: draft.frequency === 'daily' ? null : draft.executionDay,
    executionHour: draft.executionHour,
    executionMinute: 0,
    endDate: draft.endDate ? `${draft.endDate}T23:59:59.000Z` : null,
  };
}

export function draftFromSchedule(schedule: AutoFundSchedule): AutoFundDraft {
  return {
    amount: schedule.amount.toFixed(2),
    frequency: schedule.frequency,
    executionDay: schedule.executionDay,
    executionHour: schedule.executionHour,
    endDate: toDateInput(schedule.endDate),
  };
}

export function emptyDraft(): AutoFundDraft {
  return { amount: '', frequency: 'monthly', executionDay: 1, executionHour: 9, endDate: null };
}
