/**
 * Scheduled transfers: the shape the API returns, and the words the screens use for it.
 * Server rules live in api-server/src/scheduledTransfers/policy.ts; this only describes.
 */
export type ScheduleFrequency = 'once' | 'daily' | 'weekly' | 'monthly' | 'yearly';
export type ScheduleStatus = 'active' | 'paused' | 'cancelled' | 'completed';

export interface ScheduledTransfer {
  id: number;
  kind: 'internal' | 'external';
  toUserId: string | null;
  bankCode: string | null;
  bankName: string | null;
  accountNumber: string | null;
  recipientName: string | null;
  recipientAccount: string | null;
  amount: number;
  note: string | null;
  frequency: ScheduleFrequency;
  executionHour: number;
  executionMinute: number;
  startDate: string;
  endDate: string | null;
  nextRunAt: string | null;
  status: ScheduleStatus;
  runsSucceeded: number;
  lastRunAt: string | null;
  lastOutcome: 'succeeded' | 'retrying' | 'skipped' | null;
  lastMessage: string | null;
}

/** The recurring choices (a one-time payment is the other tab). */
export const FREQUENCY_OPTIONS: Array<{ value: Exclude<ScheduleFrequency, 'once'>; label: string }> = [
  { value: 'daily', label: 'Daily' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'yearly', label: 'Yearly' },
];

/** Every hour of the day, for the time picker. */
export const HOUR_OPTIONS: Array<{ value: string; label: string }> = Array.from({ length: 24 }, (_, h) => ({
  value: String(h),
  label: `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'AM' : 'PM'}`,
}));

/** Every minute of the hour, so any time can be picked. */
export const MINUTE_OPTIONS: Array<{ value: string; label: string }> = Array.from({ length: 60 }, (_, m) => ({
  value: String(m),
  label: `:${String(m).padStart(2, '0')}`,
}));

/** The time used when none is picked. */
export const DEFAULT_RUN_TIME = { hour: 9, minute: 0 } as const;

/**
 * The time a schedule runs when the customer leaves the time blank: 9:00 AM, or, for a payment
 * starting today after 9:00 AM Lagos time, the start of the next hour. `nowUtcMs` is injected for tests.
 * Lagos is UTC+1 all year (no daylight saving), so no time-zone database is needed.
 */
export function defaultRunTime(startDate: string, nowUtcMs: number = Date.now()): { hour: number; minute: number } {
  const lagos = new Date(nowUtcMs + 60 * 60 * 1000);
  const todayYmd = lagos.toISOString().slice(0, 10);
  if (startDate !== todayYmd) return { ...DEFAULT_RUN_TIME };
  const h = lagos.getUTCHours();
  const m = lagos.getUTCMinutes();
  if (h < DEFAULT_RUN_TIME.hour) return { ...DEFAULT_RUN_TIME };
  // The next whole hour; past 11 PM there is no slot left today.
  return h >= 23 ? { hour: 23, minute: Math.min(59, m + 10) } : { hour: h + 1, minute: 0 };
}

/** True when a date and Lagos time have already passed. */
export function isInPast(startDate: string, hour: number, minute: number, nowUtcMs: number = Date.now()): boolean {
  const [y, mo, d] = startDate.split('-').map(Number);
  if (!y || !mo || !d) return false;
  const runUtc = Date.UTC(y, mo - 1, d, hour - 1, minute);
  return runUtc <= nowUtcMs;
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function ordinal(n: number): string {
  const s = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th';
  return `${n}${s}`;
}

export function timeLabel(hour: number, minute = 0): string {
  const h = hour % 12 === 0 ? 12 : hour % 12;
  return `${h}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Every Monday at 9:00 AM", "On 2 Nov 2026 at 1:00 PM", "Monthly on the 25th at 9:00 AM". */
export function describeCadence(
  s: Pick<ScheduledTransfer, 'frequency' | 'startDate' | 'executionHour'> & { executionMinute?: number },
): string {
  const [y, m, d] = s.startDate.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  const at = `at ${timeLabel(s.executionHour, s.executionMinute ?? 0)}`;
  switch (s.frequency) {
    case 'once':
      return `On ${date.toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })} ${at}`;
    case 'daily':
      return `Every day ${at}`;
    case 'weekly':
      return `Every ${WEEKDAYS[date.getUTCDay()]} ${at}`;
    case 'monthly':
      return `Monthly on the ${ordinal(d)} ${at}`;
    case 'yearly':
      return `Every year on ${d} ${MONTHS[m - 1]} ${at}`;
  }
}

/** When the next payment goes, in Lagos time, or why there is none. */
export function describeNextRun(s: Pick<ScheduledTransfer, 'status' | 'nextRunAt'>): string {
  if (s.status === 'paused') return 'Paused';
  if (s.status === 'completed') return 'Finished';
  if (s.status === 'cancelled') return 'Cancelled';
  if (!s.nextRunAt) return 'No payment due';
  const next = new Date(s.nextRunAt);
  return `Next: ${next.toLocaleString('en-NG', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'Africa/Lagos',
  })}`;
}

/** Monthly schedules run on day 1 to 28, so the date exists in every month. */
export function startDateProblem(frequency: ScheduleFrequency, ymd: string): string | null {
  if (frequency === 'yearly' && ymd.slice(5) === '02-29') {
    return 'Yearly payments cannot start on 29 February, because most years do not have one.';
  }
  if (frequency !== 'monthly') return null;
  const day = Number(ymd.split('-')[2]);
  return day > 28 ? 'Monthly payments can start on day 1 to 28, so the date exists in every month.' : null;
}

/** PulsePay first in the bank list, so the instant, free option is the first one seen. */
export const PULSEPAY_BANK = { code: 'pulsepay', name: 'PulsePay' } as const;
