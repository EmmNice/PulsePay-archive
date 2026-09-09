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
  /**
   * Stopped BY THE CUSTOMER, intact and resumable.
   *
   * This state did not exist, and its absence was doing real damage. The mobile detail screen
   * offers an on/off toggle whose OFF position called **cancel** — so a customer who meant
   * "skip this for a while" destroyed the subscription instead. And because `resumeSubscription`
   * only accepts `SUSPENDED`, cancelling was a one-way door: turning the toggle back on was
   * impossible, and they had to create a new subscription and pay a fresh first cycle to undo a
   * pause they never intended.
   *
   * PAUSED is deliberately distinct from SUSPENDED. Both stop billing, but they differ in who
   * decided and what it means: SUSPENDED is the engine giving up after dunning, and is a
   * problem to be told about. PAUSED is a choice, and must never be reported as a failure.
   */
  PAUSED: "PAUSED",
  /** Retries exhausted. Billing has stopped; the customer may resume. */
  SUSPENDED: "SUSPENDED",
  /** Ended by the customer. */
  CANCELLED: "CANCELLED",
} as const;

/**
 * States a customer can resume FROM.
 *
 * `SUSPENDED` (the engine gave up) and `PAUSED` (they chose to stop) are both intact
 * subscriptions with billing halted, so both can be restarted. `CANCELLED` is terminal by
 * definition and `ACTIVE`/`PAST_DUE` are already running.
 */
export const RESUMABLE_STATUSES = [SUBSCRIPTION_STATUS.SUSPENDED, SUBSCRIPTION_STATUS.PAUSED] as const;

/** States a customer can pause FROM — anything currently billing. */
export const PAUSABLE_STATUSES = [SUBSCRIPTION_STATUS.ACTIVE, SUBSCRIPTION_STATUS.PAST_DUE] as const;

export function isResumable(status: string): boolean {
  return (RESUMABLE_STATUSES as readonly string[]).includes(status);
}

export function isPausable(status: string): boolean {
  return (PAUSABLE_STATUSES as readonly string[]).includes(status);
}

export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUS)[keyof typeof SUBSCRIPTION_STATUS];

/** Outcomes recorded against every attempt. Append-only audit vocabulary. */
export const BILLING_OUTCOME = {
  CHARGED: "CHARGED",
  INSUFFICIENT_FUNDS: "INSUFFICIENT_FUNDS",
  /** Dunning exhausted — the cycle is given up on and the subscription suspended. */
  ABANDONED: "ABANDONED",
  /** The stored amount is not a chargeable number. Refuses rather than trusts it. */
  INVALID_AMOUNT: "INVALID_AMOUNT",
  /**
   * The live price has risen above what the customer authorised. Nothing was charged.
   *
   * The counterpart to re-pricing from the provider's catalogue at execution time. Fetching a live
   * price is only safe because there is a ceiling — otherwise a background job would debit whatever
   * a third party's catalogue happened to return, and a provider pricing error or a units mix-up
   * would become a debit nobody agreed to. This is the outcome recorded when that ceiling bites.
   */
  PRICE_EXCEEDS_MANDATE: "PRICE_EXCEEDS_MANDATE",
  /** Anything unexpected. The transaction rolled back; nothing moved. */
  ERROR: "ERROR",
} as const;

export type BillingOutcome = (typeof BILLING_OUTCOME)[keyof typeof BILLING_OUTCOME];

/**
 * How long to wait before each dunning retry, in hours from the failed attempt.
 *
 * Front-loaded on purpose. Most failures are a customer who has not topped up yet, and the
 * common case is resolved the same day — so the first retry comes quickly, and the second sits
 * at the far end of the window rather than hammering a wallet that is plainly not going to be
 * funded. The number of entries IS the retry budget.
 *
 * ## Two retries across 48 hours
 *
 * Cumulative from the first failed attempt at T:
 *
 *   attempt 1  T          the scheduled charge
 *   attempt 2  T + 6h     6 hours later
 *   attempt 3  T + 48h    42 hours after that
 *   ── ladder spent → suspend, notify, stop asking ──
 *
 * This was `[6, 24, 48, 72]`, which is FOUR retries spanning T+6h to T+150h — a six-and-a-quarter
 * day tail. That is too long to leave a customer's cable subscription in an indeterminate state,
 * and it means six days of failing calls into a provider's API for a wallet that has been empty
 * since the first attempt.
 *
 * `MAX_ATTEMPTS_PER_CYCLE` derives from this array's length, so this is the single edit point for
 * the whole retry budget — changing the ladder cannot leave the cap disagreeing with it.
 */
export const DUNNING_SCHEDULE_HOURS = [6, 42] as const;

/** Attempts allowed per cycle: the first, plus one per rung of the ladder. */
export const MAX_ATTEMPTS_PER_CYCLE = DUNNING_SCHEDULE_HOURS.length + 1;

/**
 * The whole dunning window, in hours — the sum of the ladder, not its last rung.
 *
 * Quoted to the customer ("we will try again for the next 48 hours") and asserted in tests, so
 * the promise in the copy is computed from the schedule rather than written down beside it and
 * left to drift.
 */
export const DUNNING_WINDOW_HOURS = DUNNING_SCHEDULE_HOURS.reduce((a, b) => a + b, 0);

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
    /*
     * ── THE INTERVALS BETWEEN A WEEK AND A MONTH ──────────────────────────────
     *
     * Added because the offered set was `weekly | monthly` and a great many real bills sit between
     * the two. Reported as: "some people may want to set a few days before their current expires,
     * weeks like 2 week 3 week."
     *
     * Expressed in DAYS rather than as fractions of a month, deliberately. "Every two weeks" means
     * fourteen days to the person who chose it — 26 charges a year, always on the same weekday.
     * Implementing it as "half a month" would drift the weekday and produce 24, which is a different
     * commitment from the one they agreed to.
     *
     * `setUTCDate` past the end of the month rolls over correctly, so no clamping is needed here —
     * unlike the monthly case, which has to survive 31 January.
     */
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

/**
 * How long before a charge the customer is warned that their balance is short.
 *
 * 24 hours: long enough to top up before the money is due, short enough that the balance we
 * checked is still broadly the balance they will have. Warning a week ahead against a balance
 * that changes daily produces a "please top up" for a wallet that will be funded anyway, and
 * teaches the customer to ignore the message.
 */
export const PRE_DEBIT_WARNING_HOURS = 24;

/** Frequencies the biller can advance. Used to validate at creation time. */
/**
 * Every interval the biller can advance.
 *
 * Ordered shortest to longest, which is also the order the apps render them — a list that runs
 * `daily, monthly, weekly` invites somebody to pick the wrong one at a glance.
 *
 * `every_2_weeks` and `every_3_weeks` are named by their length rather than as "fortnightly" and
 * "triweekly": the first is unfamiliar to plenty of customers and the second is genuinely ambiguous
 * (three times a week, or once every three weeks?). An identifier that appears in logs, in an admin
 * screen and in a support conversation is worth spelling out.
 */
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
