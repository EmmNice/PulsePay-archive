// Explains why the balance moved between two points, reporting any remainder instead of absorbing it.
//
// Each row's effect is `availableBalanceAfter - availableBalanceBefore` (written by
// `runningBalance()`), not a type-based rule. Vault deposits and card funding are not spending but
// do move the wallet balance. Rows without those columns fall back to the signed amount and are
// counted in `rowsWithoutLedgerEffect`. `fullyExplained` is true only when the gap is within one kobo.

import { extractMerchant, humaniseType, moneyDirection } from "./categorise.js";
import { sanitiseCounterparty } from "../ai/finContext.js";

/** Most movements itemised in one reconciliation. */
export const MAX_BALANCE_MOVEMENTS = 20;

/** A gap at or under one kobo is rounding, not a missing transaction. */
const KOBO = 0.01;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function toDate(value: unknown): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d;
}

export interface BalanceAffectingTransaction {
  amount: unknown;
  type?: string | null;
  direction?: string | null;
  note?: string | null;
  transferNote?: string | null;
  status?: string | null;
  createdAt?: Date | string | null;
  counterparty?: string | null;
  availableBalanceBefore?: unknown;
  availableBalanceAfter?: unknown;
}

export interface BalanceMovement {
  date: string;
  label: string;
  amount: number;
  direction: "in" | "out";
  counterparty: string;
  note: string;
  status: string;
}

export interface BalanceReconciliation {
  fromLabel: string;
  fromBalance: number;
  toLabel: string;
  toBalance: number;
  /** Negative for a decrease. The figure the customer is asking about. */
  observedChange: number;
  /** Sum of the balance effect of every row in the window. */
  accountedChange: number;
  /** observedChange − accountedChange. Non-zero means something is missing; say so. */
  unexplained: number;
  fullyExplained: boolean;
  movements: BalanceMovement[];
  movementCount: number;
  truncated: boolean;
  rowsWithoutLedgerEffect: number;
}

/**
 * The effect one row had on the balance.
 *
 * Prefers the row's own before/after columns. Returns `fromLedger: false` when it had to fall
 * back to the signed amount, so the caller can report how much of the reconciliation rests on
 * an inference rather than on the ledger.
 */
export function balanceEffect(tx: BalanceAffectingTransaction): {
  effect: number;
  fromLedger: boolean;
} {
  // Check for absence before coercing: Number(null) is 0, which would make a row with no balance
  // columns look like a zero movement and drop it from `accounted`.
  const numeric = (value: unknown): number | null => {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };

  const before = numeric(tx.availableBalanceBefore);
  const after = numeric(tx.availableBalanceAfter);

  if (before !== null && after !== null) {
    return { effect: round2(after - before), fromLedger: true };
  }

  const amount = Math.abs(Number(tx.amount) || 0);
  const signed = moneyDirection(tx) === "in" ? amount : -amount;
  return { effect: round2(signed), fromLedger: false };
}

function safeNote(tx: BalanceAffectingTransaction): string {
  const raw = String(tx.note ?? tx.transferNote ?? "").trim();
  return raw.length > 120 ? `${raw.slice(0, 120)}…` : raw;
}

/**
 * Reconcile two balances against the transactions between them.
 *
 * `transactions` must already be filtered to the window. The caller resolves the boundaries
 * (an end-of-day close in Lagos, "now") alongside the balances.
 */
export function buildBalanceReconciliation(params: {
  fromLabel: string;
  fromBalance: number;
  toLabel: string;
  toBalance: number;
  transactions: readonly BalanceAffectingTransaction[];
  maxMovements?: number;
}): BalanceReconciliation {
  const max = params.maxMovements ?? MAX_BALANCE_MOVEMENTS;

  let accounted = 0;
  let rowsWithoutLedgerEffect = 0;
  const movements: BalanceMovement[] = [];

  for (const tx of params.transactions) {
    const { effect, fromLedger } = balanceEffect(tx);
    if (!fromLedger) rowsWithoutLedgerEffect += 1;
    if (effect === 0) continue;

    accounted += effect;

    const at = toDate(tx.createdAt);
    movements.push({
      date: at ? at.toISOString().slice(0, 10) : "unknown date",
      label: humaniseType(tx.type),
      amount: round2(Math.abs(effect)),
      // From the effect, not the type: a row that increased the balance is money in.
      direction: effect > 0 ? "in" : "out",
      counterparty: sanitiseCounterparty(tx.counterparty) || extractMerchant(tx) || "",
      note: safeNote(tx),
      status: String(tx.status ?? "unknown").trim().toLowerCase() || "unknown",
    });
  }

  const observedChange = round2(params.toBalance - params.fromBalance);
  const accountedChange = round2(accounted);
  const unexplained = round2(observedChange - accountedChange);

  // Largest first.
  movements.sort((a, b) => b.amount - a.amount);

  return {
    fromLabel: params.fromLabel,
    fromBalance: round2(params.fromBalance),
    toLabel: params.toLabel,
    toBalance: round2(params.toBalance),
    observedChange,
    accountedChange,
    unexplained,
    fullyExplained: Math.abs(unexplained) <= KOBO,
    movements: movements.slice(0, max),
    movementCount: movements.length,
    truncated: movements.length > max,
    rowsWithoutLedgerEffect,
  };
}

export interface DailyBalanceChange {
  date: string;
  closing: number;
  change: number;
  accounted: number;
  unexplained: number;
  fullyExplained: boolean;
  movementCount: number;
}

/**
 * Per-day balance movement across the end-of-day snapshots.
 *
 * Answers "why was Friday down" for any day in the window without itemising every day's
 * transactions in the prompt. `dailyBalances` is newest-first, as `dailyClosingBalances`
 * returns it; the oldest entry is dropped because there is no earlier close to compare it to.
 */
export function buildDailyBalanceChanges(params: {
  dailyBalances: ReadonlyArray<{ date: string; closing: number }>;
  transactions: readonly BalanceAffectingTransaction[];
  /** Resolves a transaction to a Lagos calendar day, so days line up with the snapshots. */
  dayOf: (value: Date) => string;
}): DailyBalanceChange[] {
  const byDay = new Map<string, { accounted: number; count: number }>();

  for (const tx of params.transactions) {
    const at = toDate(tx.createdAt);
    if (!at) continue;
    const day = params.dayOf(at);
    const { effect } = balanceEffect(tx);
    if (effect === 0) continue;
    const row = byDay.get(day) ?? { accounted: 0, count: 0 };
    row.accounted += effect;
    row.count += 1;
    byDay.set(day, row);
  }

  const out: DailyBalanceChange[] = [];

  // Newest-first, so entry i+1 is the previous close for entry i.
  for (let i = 0; i < params.dailyBalances.length - 1; i += 1) {
    const today = params.dailyBalances[i]!;
    const previous = params.dailyBalances[i + 1]!;
    const change = round2(today.closing - previous.closing);
    const row = byDay.get(today.date) ?? { accounted: 0, count: 0 };
    const accounted = round2(row.accounted);
    const unexplained = round2(change - accounted);

    out.push({
      date: today.date,
      closing: round2(today.closing),
      change,
      accounted,
      unexplained,
      fullyExplained: Math.abs(unexplained) <= KOBO,
      movementCount: row.count,
    });
  }

  return out;
}
