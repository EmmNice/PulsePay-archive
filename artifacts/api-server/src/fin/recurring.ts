import { categorise, extractMerchant, type CategorisableTransaction } from "./categorise.js";
import { sanitiseCounterparty } from "../ai/finContext.js";

export const MIN_OCCURRENCES = 3;

const INTERVAL_TOLERANCE = 0.25;

const AMOUNT_TOLERANCE = 0.15;

const DAY_MS = 86_400_000;

export type Cadence = "weekly" | "fortnightly" | "monthly" | "irregular";

export interface RecurringPattern {
  payee: string;
  category: string;
  categoryLabel: string;
  typicalAmount: number;
  occurrences: number;
  cadence: Cadence;
  averageIntervalDays: number;
  firstSeen: string;
  lastSeen: string;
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
    if (cat.flow !== "out") continue;
    if (cat.key === "fees") continue;

    const amount = Math.abs(Number(tx.amount) || 0);
    if (amount === 0) continue;
    const at = toDate(tx.createdAt);
    if (!at) continue;

    const payee = sanitiseCounterparty(tx.counterparty) || extractMerchant(tx);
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

    const consistent = hits.every(
      (h) => Math.abs(h.amount - typical) / typical <= AMOUNT_TOLERANCE,
    );
    if (!consistent) continue;

    const intervals: number[] = [];
    for (let i = 1; i < hits.length; i += 1) {
      intervals.push((hits[i]!.at.getTime() - hits[i - 1]!.at.getTime()) / DAY_MS);
    }
    if (intervals.some((d) => d < 1)) continue;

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
  daysAway: number;
  status: string;
}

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

export function committedTotal(commitments: readonly Commitment[]): number {
  return commitments.reduce((sum, c) => sum + c.amount, 0);
}
