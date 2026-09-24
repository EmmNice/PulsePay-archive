export const SUBSCRIPTION_STATUS = {
  ACTIVE: "ACTIVE",
  PAST_DUE: "PAST_DUE",
  PAUSED: "PAUSED",
  SUSPENDED: "SUSPENDED",
  CANCELLED: "CANCELLED",
} as const;

export const RESUMABLE_STATUSES = [SUBSCRIPTION_STATUS.SUSPENDED, SUBSCRIPTION_STATUS.PAUSED] as const;

export const PAUSABLE_STATUSES = [SUBSCRIPTION_STATUS.ACTIVE, SUBSCRIPTION_STATUS.PAST_DUE] as const;

export function isResumable(status: string): boolean {
  return (RESUMABLE_STATUSES as readonly string[]).includes(status);
}

export function isPausable(status: string): boolean {
  return (PAUSABLE_STATUSES as readonly string[]).includes(status);
}

export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUS)[keyof typeof SUBSCRIPTION_STATUS];

export const BILLING_OUTCOME = {
  CHARGED: "CHARGED",
  INSUFFICIENT_FUNDS: "INSUFFICIENT_FUNDS",
  ABANDONED: "ABANDONED",
  INVALID_AMOUNT: "INVALID_AMOUNT",
  PRICE_EXCEEDS_MANDATE: "PRICE_EXCEEDS_MANDATE",
  ERROR: "ERROR",
} as const;

export type BillingOutcome = (typeof BILLING_OUTCOME)[keyof typeof BILLING_OUTCOME];

export const DUNNING_SCHEDULE_HOURS = [6, 42] as const;

export const MAX_ATTEMPTS_PER_CYCLE = DUNNING_SCHEDULE_HOURS.length + 1;

export const DUNNING_WINDOW_HOURS = DUNNING_SCHEDULE_HOURS.reduce((a, b) => a + b, 0);

export function nextRetryAfter(retryCount: number, from: Date): Date | null {
  const hours = DUNNING_SCHEDULE_HOURS[retryCount - 1];
  if (hours === undefined) return null;
  return new Date(from.getTime() + hours * 60 * 60 * 1000);
}

export function cycleKeyFor(dueDate: Date | string): string {
  const d = dueDate instanceof Date ? dueDate : new Date(dueDate);
  return d.toISOString().slice(0, 10);
}

export function advanceDueDate(from: Date, frequency: string): Date {
  const next = new Date(from);
  switch (frequency) {
    case "daily":
      next.setUTCDate(next.getUTCDate() + 1);
      return next;
    case "weekly":
      next.setUTCDate(next.getUTCDate() + 7);
      return next;
    case "every_2_weeks":
      next.setUTCDate(next.getUTCDate() + 14);
      return next;
    case "every_3_weeks":
      next.setUTCDate(next.getUTCDate() + 21);
      return next;
    case "monthly":
      next.setUTCMonth(next.getUTCMonth() + 1);
      return next;
    case "yearly":
      next.setUTCFullYear(next.getUTCFullYear() + 1);
      return next;
    default:
      throw new Error(`Unsupported subscription frequency: ${frequency}`);
  }
}

export const PRE_DEBIT_WARNING_HOURS = 24;

export const SUPPORTED_FREQUENCIES = [
  "daily",
  "weekly",
  "every_2_weeks",
  "every_3_weeks",
  "monthly",
  "yearly",
] as const;

export function isSupportedFrequency(value: string): boolean {
  return (SUPPORTED_FREQUENCIES as readonly string[]).includes(value);
}
