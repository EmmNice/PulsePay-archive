// The subscription register: every recurring payment and its lifecycle state, for Fin.
//
// `upcomingCommitments` in recurring.ts drops stopped rows and anything beyond 45 days, and
// affordability depends on it, so it stays unchanged. This module keeps all five states:
//   active     billing normally
//   past_due   a charge failed for lack of funds; retries are scheduled
//   paused     stopped by the customer; resumable, not a failure
//   suspended  dunning gave up; a billing failure to report
//   cancelled  ended by the customer
// Paused and suspended both stop billing but must not be conflated.
//
// `scheduledRestOfMonth` counts only the next payment per subscription, because later dates are not
// on record. `repeatsWithinMonth` flags weekly and similar cadences so Fin can say so.

const DAY_MS = 86_400_000;

export const SUBSCRIPTION_STATES = [
  "active",
  "past_due",
  "paused",
  "suspended",
  "cancelled",
] as const;

export type SubscriptionState = (typeof SUBSCRIPTION_STATES)[number] | "unknown";

/** States in which PulsePay still intends to take money. */
const BILLING_STATES: ReadonlySet<string> = new Set(["active", "past_due"]);

/** Cadences that can bill more than once inside one calendar month. */
const SUB_MONTH_REPEATERS: ReadonlySet<string> = new Set([
  "daily",
  "weekly",
  "fortnightly",
  "biweekly",
]);

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function toDate(value: unknown): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d;
}

function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export interface SubscriptionRecord {
  name?: string | null;
  amount: unknown;
  frequency?: string | null;
  nextPaymentDate?: Date | string | null;
  isActive?: boolean | null;
  status?: string | null;
  pausedAt?: Date | string | null;
  createdAt?: Date | string | null;
}

export interface SubscriptionEntry {
  name: string;
  amount: number;
  frequency: string;
  /** Verbatim lifecycle state, lowercased. "unknown" when the column holds something new. */
  state: SubscriptionState;
  /** Whether PulsePay still intends to collect. Derived from state, never from isActive alone. */
  billing: boolean;
  /** Only set when billing; a stopped subscription's stored date is stale. */
  nextPaymentOn: string | null;
  daysUntilNextPayment: number | null;
  pausedOn: string | null;
  startedOn: string | null;
}

export interface SubscriptionsContext {
  entries: SubscriptionEntry[];
  billingCount: number;
  stoppedCount: number;
  /** Sum of the next payment of each billing subscription due before this month ends. */
  scheduledRestOfMonth: number;
  scheduledRestOfMonthCount: number;
  /** True when a billing subscription bills more often than monthly. See the module header. */
  repeatsWithinMonth: boolean;
  none: boolean;
}

/** Normalise the status column, keeping unknown values visible rather than defaulting them. */
export function normaliseSubscriptionState(raw: unknown): SubscriptionState {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value) return "unknown";
  return (SUBSCRIPTION_STATES as readonly string[]).includes(value)
    ? (value as SubscriptionState)
    : "unknown";
}

export function buildSubscriptionsContext(params: {
  subscriptions: readonly SubscriptionRecord[];
  now?: Date;
  /** Exclusive end of the current month, in the same Lagos-resolved form the periods use. */
  monthEnd?: Date;
}): SubscriptionsContext {
  const now = params.now ?? new Date();
  const monthEnd = params.monthEnd ?? null;

  const entries: SubscriptionEntry[] = [];
  let scheduledRestOfMonth = 0;
  let scheduledRestOfMonthCount = 0;
  let repeatsWithinMonth = false;

  for (const s of params.subscriptions) {
    const state = normaliseSubscriptionState(s.status);

    // An unknown status is treated as billing only when isActive agrees, so a state this code
    // has not been taught about cannot silently become "stopped" and hide a live debit.
    const billing = state === "unknown" ? s.isActive !== false : BILLING_STATES.has(state);

    const amount = round2(Math.abs(Number(s.amount) || 0));
    const frequency = String(s.frequency ?? "").trim().toLowerCase() || "monthly";
    const due = toDate(s.nextPaymentDate);

    if (billing && due && monthEnd && due.getTime() < monthEnd.getTime() && amount > 0) {
      scheduledRestOfMonth += amount;
      scheduledRestOfMonthCount += 1;
      if (SUB_MONTH_REPEATERS.has(frequency)) repeatsWithinMonth = true;
    }

    entries.push({
      name: String(s.name ?? "").trim() || "Subscription",
      amount,
      frequency,
      state,
      billing,
      nextPaymentOn: billing && due ? isoDay(due) : null,
      daysUntilNextPayment:
        billing && due ? Math.round((due.getTime() - now.getTime()) / DAY_MS) : null,
      pausedOn: (() => {
        const paused = toDate(s.pausedAt);
        return paused ? isoDay(paused) : null;
      })(),
      startedOn: (() => {
        const created = toDate(s.createdAt);
        return created ? isoDay(created) : null;
      })(),
    });
  }

  // Billing first, then soonest due, then largest.
  entries.sort((a, b) => {
    if (a.billing !== b.billing) return a.billing ? -1 : 1;
    const ad = a.daysUntilNextPayment;
    const bd = b.daysUntilNextPayment;
    if (ad !== null && bd !== null && ad !== bd) return ad - bd;
    if (ad !== null && bd === null) return -1;
    if (ad === null && bd !== null) return 1;
    return b.amount - a.amount;
  });

  return {
    entries,
    billingCount: entries.filter((e) => e.billing).length,
    stoppedCount: entries.filter((e) => !e.billing).length,
    scheduledRestOfMonth: round2(scheduledRestOfMonth),
    scheduledRestOfMonthCount,
    repeatsWithinMonth,
    none: entries.length === 0,
  };
}
