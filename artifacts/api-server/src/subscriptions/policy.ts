/**
 * Subscription billing policy — the single source of truth for the dunning ladder.
 *
 * Kept separate from the engine so the schedule can be read, quoted to a customer
 * and asserted in a test without starting a biller. The engine imports these; no
 * other module restates them.
 */

/** Lifecycle states a subscription can hold. */
export const SUBSCRIPTION_STATUS = {
  /** Billing normally. */
  ACTIVE: "ACTIVE",
  /** A charge failed for want of funds; retries are scheduled. */
  PAST_DUE: "PAST_DUE",
  /** Retries exhausted. Billing has stopped; the customer may resume. */
  SUSPENDED: "SUSPENDED",
  /** Ended by the customer. */
  CANCELLED: "CANCELLED",
} as const;

export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUS)[keyof typeof SUBSCRIPTION_STATUS];

/** Outcomes recorded against every attempt. Append-only audit vocabulary. */
export const BILLING_OUTCOME = {
  CHARGED: "CHARGED",
  INSUFFICIENT_FUNDS: "INSUFFICIENT_FUNDS",
  /** Dunning exhausted — the cycle is given up on and the subscription suspended. */
  ABANDONED: "ABANDONED",
  /** The stored amount is not a chargeable number. Refuses rather than trusts it. */
  INVALID_AMOUNT: "INVALID_AMOUNT",
  /** Anything unexpected. The transaction rolled back; nothing moved. */
  ERROR: "ERROR",
} as const;

export type BillingOutcome = (typeof BILLING_OUTCOME)[keyof typeof BILLING_OUTCOME];

/**
 * How long to wait before each dunning retry, in hours from the failed attempt.
 *
 * Front-loaded on purpose. Most failures are a customer who has not topped up
 * yet, and the common case is resolved within a day — so the first two retries
 * come quickly, then the interval widens rather than hammering a wallet that is
 * plainly not going to be funded. The number of entries IS the retry budget:
 * four failures after the first attempt, spanning just over three days.
 */
export const DUNNING_SCHEDULE_HOURS = [6, 24, 48, 72] as const;

/** Attempts allowed per cycle: the first, plus one per rung of the ladder. */
export const MAX_ATTEMPTS_PER_CYCLE = DUNNING_SCHEDULE_HOURS.length + 1;

/**
 * When the next retry is due after `retryCount` consecutive failures.
 *
 * Returns null once the ladder is spent, which is the signal to abandon the cycle
 * and suspend rather than keep trying.
 */
export function nextRetryAfter(retryCount: number, from: Date): Date | null {
  const hours = DUNNING_SCHEDULE_HOURS[retryCount - 1];
  if (hours === undefined) return null;
  return new Date(from.getTime() + hours * 60 * 60 * 1000);
}

/**
 * The cycle a due date belongs to, as `YYYY-MM-DD`.
 *
 * Date-only, in UTC, deliberately: the key must be stable for a whole cycle so
 * that every attempt at it — including one made in a different hour, by a
 * different instance, after a restart — computes the same value. A timestamp
 * would give each attempt its own key and defeat the uniqueness guarantee.
 */
export function cycleKeyFor(dueDate: Date | string): string {
  const d = dueDate instanceof Date ? dueDate : new Date(dueDate);
  return d.toISOString().slice(0, 10);
}

/**
 * Advance a due date by one billing period.
 *
 * Throws on an unrecognised frequency instead of returning the date unchanged.
 * The old code fell through silently, which left the subscription permanently due
 * and re-charged it on every pass — a corrupt `frequency` string became a
 * repeating debit.
 */
export function advanceDueDate(from: Date, frequency: string): Date {
  const next = new Date(from);
  switch (frequency) {
    case "daily":
      next.setUTCDate(next.getUTCDate() + 1);
      return next;
    case "weekly":
      next.setUTCDate(next.getUTCDate() + 7);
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

/** Frequencies the biller can advance. Used to validate at creation time. */
export const SUPPORTED_FREQUENCIES = ["daily", "weekly", "monthly", "yearly"] as const;

export function isSupportedFrequency(value: string): boolean {
  return (SUPPORTED_FREQUENCIES as readonly string[]).includes(value);
}
