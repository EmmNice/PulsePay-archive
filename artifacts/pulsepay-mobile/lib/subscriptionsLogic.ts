/**
 * Subscription presentation + validation logic — pure, no React Native imports,
 * so the status/validation/date rules are unit-tested without a device.
 *
 * Mirrors the api-server contract (src/routes/routes.ts subscription handlers and
 * lib/db subscriptions table): the client validates exactly what the server does
 * so the Create button is only enabled for a request that will succeed, and money
 * never leaves on a request the server would have rejected.
 */

export type SubscriptionFrequency = 'weekly' | 'monthly' | 'yearly';

export type SubscriptionStatus = 'ACTIVE' | 'PAST_DUE' | 'SUSPENDED' | 'CANCELLED';

export interface Subscription {
  id: number;
  walletId: number;
  name: string;
  amount: string;
  frequency: string;
  nextPaymentDate: string;
  isActive: boolean;
  status?: SubscriptionStatus | null;
  retryCount?: number | null;
  nextRetryAt?: string | null;
  lastChargedAt?: string | null;
  lastFailureReason?: string | null;
  currentCycleKey?: string | null;
  createdAt?: string | null;
}

export interface BillingAttempt {
  cycle: string;
  attempt: number;
  outcome: string;
  amount: string;
  at: string;
}

export const SUPPORTED_FREQUENCIES: SubscriptionFrequency[] = ['weekly', 'monthly', 'yearly'];

export const FREQUENCY_LABELS: Record<SubscriptionFrequency, string> = {
  weekly: 'Weekly',
  monthly: 'Monthly',
  yearly: 'Yearly',
};

/** Server ceiling: the create handler rejects amounts over ₦1,000,000. */
export const MAX_SUBSCRIPTION_AMOUNT = 1_000_000;

/** The server's amount contract: digits with up to two decimal places. */
export const AMOUNT_PATTERN = /^\d+(\.\d{1,2})?$/;

export function frequencyLabel(frequency: string): string {
  return FREQUENCY_LABELS[frequency as SubscriptionFrequency] ?? capitalise(frequency);
}

function capitalise(s: string): string {
  const t = String(s ?? '').trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1).toLowerCase() : t;
}

export type SubscriptionTone = 'success' | 'warning' | 'destructive' | 'muted';

/**
 * Badge label + tone for a subscription.
 *
 * Prefers the lifecycle `status` column; falls back to `isActive` for older rows
 * that predate it (Active / Cancelled), which is exactly what the web card shows.
 */
export function subscriptionStatusPresentation(sub: Pick<Subscription, 'status' | 'isActive'>): {
  label: string;
  tone: SubscriptionTone;
} {
  switch (sub.status) {
    case 'ACTIVE':
      return { label: 'Active', tone: 'success' };
    case 'PAST_DUE':
      return { label: 'Past due', tone: 'warning' };
    case 'SUSPENDED':
      return { label: 'Suspended', tone: 'destructive' };
    case 'CANCELLED':
      return { label: 'Cancelled', tone: 'muted' };
    default:
      return sub.isActive
        ? { label: 'Active', tone: 'success' }
        : { label: 'Cancelled', tone: 'muted' };
  }
}

/** A subscription can be cancelled while it is still doing something. */
export function canCancel(sub: Pick<Subscription, 'status' | 'isActive'>): boolean {
  if (sub.status) return sub.status !== 'CANCELLED';
  return sub.isActive;
}

/** Only a SUSPENDED subscription can be resumed — the server 409s otherwise. */
export function canResume(sub: Pick<Subscription, 'status'>): boolean {
  return sub.status === 'SUSPENDED';
}

export interface SubscriptionDraft {
  name: string;
  amount: string;
  frequency: string;
  /** ISO string or Date. */
  nextPaymentDate: string | Date;
}

export interface SubscriptionDraftErrors {
  name?: string;
  amount?: string;
  frequency?: string;
  nextPaymentDate?: string;
}

export interface SubscriptionDraftValidation {
  valid: boolean;
  errors: SubscriptionDraftErrors;
}

/**
 * Mirror of the server's create validation. `now` is injected so the "date must
 * not be in the past" rule is testable; it defaults to the wall clock.
 */
export function validateSubscriptionDraft(
  draft: SubscriptionDraft,
  now: Date = new Date(),
): SubscriptionDraftValidation {
  const errors: SubscriptionDraftErrors = {};

  const name = (draft.name ?? '').trim();
  if (name.length < 1) errors.name = 'Give this subscription a name';
  else if (name.length > 120) errors.name = 'Name is too long (max 120 characters)';

  const amount = (draft.amount ?? '').trim();
  if (!AMOUNT_PATTERN.test(amount)) {
    errors.amount = 'Enter an amount like 1500 or 1500.00';
  } else {
    const value = parseFloat(amount);
    if (!Number.isFinite(value) || value <= 0) errors.amount = 'Enter an amount greater than zero';
    else if (value > MAX_SUBSCRIPTION_AMOUNT) errors.amount = 'Maximum subscription amount is ₦1,000,000';
  }

  if (!SUPPORTED_FREQUENCIES.includes(draft.frequency as SubscriptionFrequency)) {
    errors.frequency = `Choose one of: ${SUPPORTED_FREQUENCIES.join(', ')}`;
  }

  const date = draft.nextPaymentDate instanceof Date ? draft.nextPaymentDate : new Date(draft.nextPaymentDate);
  if (Number.isNaN(date.getTime())) {
    errors.nextPaymentDate = 'Pick a valid date';
  } else {
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    if (date.getTime() < startOfToday) errors.nextPaymentDate = 'Pick today or a future date';
  }

  return { valid: Object.keys(errors).length === 0, errors };
}

/** The exact body the create endpoint expects. Name is lowercased, as on web. */
export function buildCreatePayload(draft: SubscriptionDraft): {
  name: string;
  amount: string;
  frequency: string;
  nextPaymentDate: string;
} {
  const date = draft.nextPaymentDate instanceof Date ? draft.nextPaymentDate : new Date(draft.nextPaymentDate);
  return {
    name: (draft.name ?? '').toLowerCase().trim(),
    amount: (draft.amount ?? '').trim(),
    frequency: draft.frequency,
    nextPaymentDate: date.toISOString(),
  };
}

export interface DatePreset {
  label: string;
  /** ISO string for the computed date. */
  value: string;
}

/**
 * First-payment date presets.
 *
 * React Native has no cross-platform date picker without a native module the app
 * does not bundle, and the first cycle is charged immediately regardless — the
 * date only anchors the recurrence — so a small set of forward presets is enough
 * and works identically on iOS and Android. `now` is injected for testability.
 */
export function datePresetOptions(now: Date = new Date()): DatePreset[] {
  const at = (days: number): string => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 9, 0, 0);
    return d.toISOString();
  };
  return [
    { label: 'Today', value: at(0) },
    { label: 'Tomorrow', value: at(1) },
    { label: 'In 3 days', value: at(3) },
    { label: 'In 1 week', value: at(7) },
    { label: 'In 2 weeks', value: at(14) },
    { label: 'In 1 month', value: at(30) },
  ];
}

/** Human outcome label for a billing attempt row. */
export function attemptOutcomeLabel(outcome: string): string {
  const map: Record<string, string> = {
    CHARGED: 'Charged',
    INSUFFICIENT_FUNDS: 'Insufficient funds',
    FAILED: 'Failed',
    RETRY_SCHEDULED: 'Retry scheduled',
    SUSPENDED: 'Suspended',
    SKIPPED: 'Skipped',
  };
  return map[outcome] ?? capitalise(outcome.replace(/_/g, ' '));
}

/** Whether a billing attempt succeeded (drives its colour). */
export function attemptSucceeded(outcome: string): boolean {
  return String(outcome).toUpperCase() === 'CHARGED';
}
