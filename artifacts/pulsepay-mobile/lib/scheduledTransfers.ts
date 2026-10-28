/**
 * Scheduled transfers: the shape the API returns, and the words the screens use for it.
 * Server rules live in api-server/src/scheduledTransfers/policy.ts; this only describes.
 */
export type ScheduleFrequency = 'once' | 'daily' | 'weekly' | 'monthly';
export type ScheduleStatus = 'active' | 'paused' | 'cancelled' | 'completed';

export interface ScheduledTransfer {
  id: number;
  toUserId: string;
  recipientName: string | null;
  recipientAccount: string | null;
  amount: number;
  note: string | null;
  frequency: ScheduleFrequency;
  executionHour: number;
  startDate: string;
  endDate: string | null;
  nextRunAt: string | null;
  status: ScheduleStatus;
  runsSucceeded: number;
  lastRunAt: string | null;
  lastOutcome: 'succeeded' | 'retrying' | 'skipped' | null;
  lastMessage: string | null;
}

export const FREQUENCY_OPTIONS: Array<{ value: ScheduleFrequency; label: string }> = [
  { value: 'once', label: 'Once' },
  { value: 'daily', label: 'Daily' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
];

export const TIME_OPTIONS: Array<{ hour: number; label: string }> = [
  { hour: 9, label: '9:00 AM' },
  { hour: 13, label: '1:00 PM' },
  { hour: 18, label: '6:00 PM' },
];

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function ordinal(n: number): string {
  const s = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th';
  return `${n}${s}`;
}

function hourLabel(hour: number): string {
  const h = hour % 12 === 0 ? 12 : hour % 12;
  return `${h}:00 ${hour < 12 ? 'AM' : 'PM'}`;
}

/** "Every Monday at 9:00 AM", "On 2 Nov 2026 at 1:00 PM", "Monthly on the 25th at 9:00 AM". */
export function describeCadence(s: Pick<ScheduledTransfer, 'frequency' | 'startDate' | 'executionHour'>): string {
  const [y, m, d] = s.startDate.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  const at = `at ${hourLabel(s.executionHour)}`;
  switch (s.frequency) {
    case 'once':
      return `On ${date.toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })} ${at}`;
    case 'daily':
      return `Every day ${at}`;
    case 'weekly':
      return `Every ${WEEKDAYS[date.getUTCDay()]} ${at}`;
    case 'monthly':
      return `Monthly on the ${ordinal(d)} ${at}`;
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
  if (frequency !== 'monthly') return null;
  const day = Number(ymd.split('-')[2]);
  return day > 28 ? 'Monthly payments can start on day 1 to 28, so the date exists in every month.' : null;
}
