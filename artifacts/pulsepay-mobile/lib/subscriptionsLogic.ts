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

/**
 * Mirrors `SUBSCRIPTION_STATUS` in the server's `subscriptions/policy.ts`.
 *
 * `PAUSED` is the customer's own stop, and it is new. Its absence is what forced the detail
 * screen's on/off toggle to call CANCEL for its off position — so "skip this month" destroyed the
 * subscription, irreversibly, because resume only accepted `SUSPENDED`.
 */
export type SubscriptionStatus = 'ACTIVE' | 'PAST_DUE' | 'PAUSED' | 'SUSPENDED' | 'CANCELLED';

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
    /*
     * A CHOICE, so it is muted rather than destructive — the tone SUSPENDED carries.
     *
     * The two states both stop billing and differ in who decided. Suspended is the engine giving
     * up after dunning and is a problem to report; paused is the customer's own decision and must
     * not be dressed as a failure. Showing "Paused" in alarm-red is how somebody comes to believe
     * their own action broke something.
     */
    case 'PAUSED':
      return { label: 'Paused', tone: 'muted' };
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

/**
 * A stopped-but-intact subscription can be restarted. Mirrors `RESUMABLE_STATUSES` on the server,
 * which 409s for anything else.
 *
 * This used to be `status === 'SUSPENDED'` only, and combined with the toggle below calling CANCEL
 * for its off position it made stopping a subscription a one-way door: a customer who meant "skip a
 * month" cancelled it, and could not turn it back on because a cancelled row is not suspended. They
 * had to create a new subscription and pay a fresh first cycle.
 */
export function canResume(sub: Pick<Subscription, 'status'>): boolean {
  return sub.status === 'SUSPENDED' || sub.status === 'PAUSED';
}

/**
 * Only something currently billing can be paused. Mirrors `PAUSABLE_STATUSES` on the server.
 *
 * `PAST_DUE` counts: a subscription mid-dunning is still trying to charge, and pausing it is a
 * perfectly reasonable response to "I cannot afford this right now" — arguably the most useful
 * moment for the control to work.
 */
export function canPause(sub: Pick<Subscription, 'status' | 'isActive'>): boolean {
  if (sub.status) return sub.status === 'ACTIVE' || sub.status === 'PAST_DUE';
  // Older rows with no lifecycle column: active means billing, so it can be paused.
  return sub.isActive;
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


/*
 * ─── Biller targets ─────────────────────────────────────────────────────────
 *
 * A subscription optionally carries `billerKind` + `billerParams` — what it actually buys.
 * Absent means "debit only", which is the right shape for a standing commitment like rent
 * that the customer only wants tracked.
 *
 * These helpers turn that stored target into something displayable. They deliberately do NOT
 * re-implement the server's `resolveBillerTarget`: whether a target is chargeable is a
 * server decision, and a second client-side validator with its own idea of "valid" is how a
 * screen ends up disagreeing with the biller about a customer's money. These only describe.
 */

/** The bill kinds a subscription can deliver. Mirrors the server's list. */
export type SubscriptionBillerKind = 'airtime' | 'data' | 'cable' | 'electricity';

/** As stored on the subscription. Every field optional — it comes back from a jsonb column. */
export interface SubscriptionBillerParams {
  network?: string | null;
  phoneNumber?: string | null;
  planId?: string | null;
  provider?: string | null;
  planName?: string | null;
  smartcardNumber?: string | null;
  meterNumber?: string | null;
  meterType?: string | null;
  itemId?: string | null;
}

/**
 * Which brand mark to draw for a subscription, or null when there is nothing to draw.
 *
 * Returns the `id`/`kind` pair `ProviderMark` expects. Null rather than a placeholder for a
 * subscription with no biller: a generic icon on "Rent" would imply we are paying someone
 * specific, and `ProviderMark` given an unknown id draws a tile for a brand that does not
 * exist.
 */
export function subscriptionBrandMark(
  billerKind: string | null | undefined,
  billerParams: unknown,
): { id: string; kind: 'network' | 'cable' | 'disco' } | null {
  const p =
    billerParams && typeof billerParams === 'object' && !Array.isArray(billerParams)
      ? (billerParams as SubscriptionBillerParams)
      : {};

  switch (billerKind) {
    case 'airtime':
    case 'data': {
      const network = String(p.network ?? '').trim();
      return network ? { id: network, kind: 'network' } : null;
    }
    case 'cable': {
      const provider = String(p.provider ?? '').trim();
      return provider ? { id: provider, kind: 'cable' } : null;
    }
    case 'electricity': {
      const disco = String(p.provider ?? '').trim();
      return disco ? { id: disco, kind: 'disco' } : null;
    }
    default:
      return null;
  }
}

/**
 * One line saying what a renewal buys — "1.5GB data to 0803 123 4567".
 *
 * Derived from the target, not from `name`, because the name is whatever the customer typed
 * and this has to describe what will really happen to their money. Returns null when there
 * is no biller, so the caller renders nothing instead of an empty line.
 */
export function describeSubscriptionBiller(
  billerKind: string | null | undefined,
  billerParams: unknown,
): string | null {
  const p =
    billerParams && typeof billerParams === 'object' && !Array.isArray(billerParams)
      ? (billerParams as SubscriptionBillerParams)
      : {};
  const s = (v: unknown) => String(v ?? '').trim();

  switch (billerKind) {
    case 'airtime': {
      const phone = s(p.phoneNumber);
      if (!phone) return null;
      return `${s(p.network) || 'Airtime'} airtime to ${formatNgPhone(phone) || phone}`;
    }
    case 'data': {
      const phone = s(p.phoneNumber);
      if (!phone) return null;
      return `${s(p.network) || 'Data'} data to ${formatNgPhone(phone) || phone}`;
    }
    case 'cable': {
      const card = s(p.smartcardNumber);
      if (!card) return null;
      const bouquet = s(p.planName);
      return `${s(p.provider).toUpperCase()}${bouquet ? ` ${bouquet}` : ''} on ${card}`;
    }
    case 'electricity': {
      const meter = s(p.meterNumber);
      if (!meter) return null;
      const type = s(p.meterType);
      return `${s(p.provider)}${type ? ` (${type})` : ''} · meter ${meter}`;
    }
    default:
      return null;
  }
}

/**
 * Nigerian mobile numbers, grouped for reading aloud: 0803 123 4567.
 *
 * Local to this module rather than imported from `recentRecipients`, because that module
 * pulls in transaction parsing this one does not need. Returns '' for anything that is not
 * eleven digits so the caller can fall back to the raw value.
 */
function formatNgPhone(raw: string): string {
  const d = raw.replace(/\D/g, '');
  if (d.length !== 11) return '';
  return `${d.slice(0, 4)} ${d.slice(4, 7)} ${d.slice(7)}`;
}
