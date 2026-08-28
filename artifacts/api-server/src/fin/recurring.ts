/**
 * What the customer pays regularly, and what is due next.
 *
 * ## Two sources, and only one of them is a fact
 *
 * KNOWN — the `subscriptions` table. A standing instruction the customer created, with an
 * amount and a `next_payment_date` PulsePay will actually act on. This is not a
 * prediction; it is a commitment the system has already made on their behalf.
 *
 * INFERRED — a pattern in the ledger. Rent paid to the same person on the 1st of three
 * consecutive months is almost certainly rent, but nothing in the database says so.
 *
 * The two are kept apart all the way through to the prompt, because collapsing them is
 * how an assistant ends up telling somebody "you have ₦65,000 of bills due this month"
 * when ₦40,000 of that is a guess. A known commitment can be stated. An inferred one has
 * to be described as a pattern.
 *
 * ## Why three occurrences and not two
 *
 * Two transactions of a similar size to the same place are a coincidence often enough to
 * matter. Two is also, mathematically, a single interval — and one interval cannot be
 * checked for regularity, so "monthly" would be an assertion about a cadence never
 * observed twice. Three occurrences give two intervals that can be compared with each
 * other, which is the least evidence on which the word "recurring" is honest.
 *
 * This is the difference between a useful feature and a plausible one. The brief asked
 * for recurring detection and also said: do not claim something is recurring unless the
 * transaction data supports that conclusion. Those pull in opposite directions, and this
 * module resolves them in favour of the second.
 */

import { categorise, extractMerchant, type CategorisableTransaction } from "./categorise.js";
import { sanitiseCounterparty } from "../ai/finContext.js";

/** The fewest occurrences from which a cadence can be observed rather than assumed. */
export const MIN_OCCURRENCES = 3;

/** How much two intervals may differ and still count as the same rhythm. */
const INTERVAL_TOLERANCE = 0.25;

/** How much the amount may vary — a bill is rarely to the naira. */
const AMOUNT_TOLERANCE = 0.15;

const DAY_MS = 86_400_000;

export type Cadence = "weekly" | "fortnightly" | "monthly" | "irregular";

export interface RecurringPattern {
  /** Who it is paid to, as recorded. */
  payee: string;
  category: string;
  categoryLabel: string;
  /** The typical amount — the median, so one unusual month does not move it. */
  typicalAmount: number;
  occurrences: number;
  cadence: Cadence;
  /** Average days between payments, for describing an irregular rhythm honestly. */
  averageIntervalDays: number;
  firstSeen: string;
  lastSeen: string;
  /**
   * When another payment would fall if the rhythm holds.
   *
   * `null` for an irregular rhythm: an average of a scattered set is not a date, and
   * putting one here would turn "you pay this every few weeks" into a diary entry.
   */
  expectedNext: string | null;
}

interface Occurrence {
  at: Date;
  amount: number;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function toDate(value: unknown): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d;
}

function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Which cadence a set of intervals describes, if any.
 *
 * Every interval has to sit inside the tolerance, not merely the average. A set of
 * 7, 7 and 60 days averages to 25 and would otherwise be reported as monthly — which is
 * true of none of the three payments observed.
 */
function cadenceOf(intervalDays: number[]): { cadence: Cadence; average: number } {
  const average = intervalDays.reduce((a, b) => a + b, 0) / intervalDays.length;
  const candidates: Array<[Cadence, number]> = [
    ["weekly", 7],
    ["fortnightly", 14],
    ["monthly", 30.44],
  ];

  for (const [cadence, expected] of candidates) {
    const allFit = intervalDays.every(
      (d) => Math.abs(d - expected) / expected <= INTERVAL_TOLERANCE,
    );
    if (allFit) return { cadence, average };
  }
  return { cadence: "irregular", average };
}

/**
 * Recurring payments inferred from the ledger.
 *
 * Grouped by payee and category rather than by amount: a rent rise from ₦150,000 to
 * ₦165,000 is the same commitment, and grouping on the amount would split it into two
 * patterns of two occurrences each and then report neither.
 */
export function detectRecurring(
  txs: readonly CategorisableTransaction[],
  now: Date = new Date(),
): RecurringPattern[] {
  const groups = new Map<
    string,
    { payee: string; category: string; categoryLabel: string; hits: Occurrence[] }
  >();

  for (const tx of txs) {
    const cat = categorise(tx);
    // Only money leaving. A salary arriving every month is recurring income, which is a
    // different thing described in a different place; a "recurring expense" total that
    // included it would be nonsense.
    if (cat.flow !== "out") continue;
    // Fees are levied by PulsePay on activity, not paid by the customer to anyone. A
    // monthly card maintenance fee is real and recurring, but it is not a bill the
    // customer can plan around or cancel, so listing it among their commitments is noise.
    if (cat.key === "fees") continue;

    const amount = Math.abs(Number(tx.amount) || 0);
    if (amount === 0) continue;
    const at = toDate(tx.createdAt);
    if (!at) continue;

    const payee = sanitiseCounterparty(tx.counterparty) || extractMerchant(tx);
    // No payee, no pattern. "You spend about ₦20,000 every month on something" is not
    // information anybody can act on.
    if (!payee) continue;

    const key = `${cat.key}::${payee.toLowerCase()}`;
    const group = groups.get(key) ?? {
      payee,
      category: cat.key,
      categoryLabel: cat.label,
      hits: [],
    };
    group.hits.push({ at, amount });
    groups.set(key, group);
  }

  const patterns: RecurringPattern[] = [];

  for (const group of groups.values()) {
    const hits = group.hits.sort((a, b) => a.at.getTime() - b.at.getTime());
    if (hits.length < MIN_OCCURRENCES) continue;

    const typical = median(hits.map((h) => h.amount));
    if (typical === 0) continue;

    /*
     * Amounts have to be in the same neighbourhood. Three transfers to the same person of
     * ₦2,000, ₦5,000 and ₦180,000 are not a subscription — they are a friend you sometimes
     * send money to, and calling that a recurring expense would put ₦180,000 into somebody's
     * committed outgoings.
     */
    const consistent = hits.every(
      (h) => Math.abs(h.amount - typical) / typical <= AMOUNT_TOLERANCE,
    );
    if (!consistent) continue;

    const intervals: number[] = [];
    for (let i = 1; i < hits.length; i += 1) {
      intervals.push((hits[i]!.at.getTime() - hits[i - 1]!.at.getTime()) / DAY_MS);
    }
    if (intervals.some((d) => d < 1)) continue; // several on one day is not a cadence

    const { cadence, average } = cadenceOf(intervals);
    const last = hits[hits.length - 1]!.at;

    patterns.push({
      payee: group.payee,
      category: group.category,
      categoryLabel: group.categoryLabel,
      typicalAmount: typical,
      occurrences: hits.length,
      cadence,
      averageIntervalDays: Math.round(average),
      firstSeen: isoDay(hits[0]!.at),
      lastSeen: isoDay(last),
      expectedNext:
        cadence === "irregular" ? null : isoDay(new Date(last.getTime() + average * DAY_MS)),
    });
  }

  return patterns.sort((a, b) => b.typicalAmount - a.typicalAmount);
}

/* -------------------------------------------------------------------------- */
/* Known commitments                                                          */
/* -------------------------------------------------------------------------- */

export interface SubscriptionLike {
  name?: string | null;
  amount: unknown;
  frequency?: string | null;
  nextPaymentDate?: Date | string | null;
  isActive?: boolean | null;
  status?: string | null;
}

export interface Commitment {
  name: string;
  amount: number;
  frequency: string;
  dueOn: string;
  /** Negative when the date has passed and the biller has not yet collected. */
  daysAway: number;
  status: string;
}

/**
 * Standing instructions PulsePay will act on, soonest first.
 *
 * Cancelled and suspended rows are excluded because nothing will be collected against
 * them. `PAST_DUE` is deliberately KEPT: the biller retries, so the money is still
 * expected to leave, and a customer planning their month needs to know that more urgently
 * than they need to know about a payment that is merely upcoming.
 */
export function upcomingCommitments(
  subs: readonly SubscriptionLike[],
  now: Date = new Date(),
  horizonDays = 45,
): Commitment[] {
  const out: Commitment[] = [];

  for (const s of subs) {
    const status = String(s.status ?? "ACTIVE").toUpperCase();
    if (status === "CANCELLED" || status === "SUSPENDED") continue;
    if (s.isActive === false) continue;

    const due = toDate(s.nextPaymentDate);
    if (!due) continue;

    const daysAway = Math.round((due.getTime() - now.getTime()) / DAY_MS);
    if (daysAway > horizonDays) continue;

    const amount = Math.abs(Number(s.amount) || 0);
    if (amount === 0) continue;

    out.push({
      name: String(s.name ?? "").trim() || "Scheduled payment",
      amount,
      frequency: String(s.frequency ?? "monthly").toLowerCase(),
      dueOn: isoDay(due),
      daysAway,
      status,
    });
  }

  return out.sort((a, b) => a.daysAway - b.daysAway);
}

/**
 * What is committed between now and the end of the horizon.
 *
 * Known commitments only. Inferred patterns are reported separately and are never added
 * into a figure the customer might treat as a bill total — see the module docblock.
 */
export function committedTotal(commitments: readonly Commitment[]): number {
  return commitments.reduce((sum, c) => sum + c.amount, 0);
}
