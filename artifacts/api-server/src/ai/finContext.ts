
/**
 * Builds the financial picture Fin is allowed to see.
 *
 * This is the single place that decides what leaves PulsePay for a model, which
 * is why it is its own module with its own tests rather than inline in a route.
 * Adding a field here is a deliberate act; there is no path by which a database
 * row reaches the model unfiltered.
 *
 * Inputs are typed structurally rather than as Drizzle rows so the decision can
 * be tested without a database, and so a schema change cannot silently widen what
 * gets sent.
 */

import {
  lagosDateString,
  lagosHumanTimestamp,
  namedPeriods,
  type PeriodWindow,
} from "./finPeriods.js";
import type { FinancialContext, PeriodTotals } from "./prompts/fin.js";

export interface TransactionLike {
  amount: unknown;
  type?: string | null;
  direction?: string | null;
  note?: string | null;
  transferNote?: string | null;
  status?: string | null;
  createdAt?: Date | string | null;
  /**
   * Who the money went to, or came from, as a DISPLAY NAME and nothing else.
   *
   * Reported as: Fin answered "Who did I sent to?" with "The record shows the transfer
   * was to a user, but no recipient name is stored against that transaction." That was
   * not caution and it was not true — the name is in `bank_transfers`, and for an
   * internal transfer the counterparty is a resolvable user. It simply never reached
   * here, because this interface had no field for it, so the model was answering
   * honestly about a context that had been built without one.
   *
   * ## What may go in this field, and what may not
   *
   * A name, and optionally the institution ("MICHAEL LINUS · OPay"). Nothing else. Both
   * of those already appear on the customer's own receipt, statement and transaction
   * history — showing them here reveals nothing the customer cannot already read.
   *
   * What must NEVER be placed here, no matter how convenient: the counterparty's
   * account number, phone number, email, balance, tier, or user id. The customer is not
   * entitled to another customer's record, and this module is the only thing standing
   * between the database and a third-party model. `sanitiseCounterparty` strips digit
   * runs and `@`-shaped text as a mechanical backstop, but the rule is upstream: the
   * caller assembles a name, not a row.
   */
  counterparty?: string | null;
}

/**
 * A counterparty label, reduced to something safe to send.
 *
 * Defence in depth rather than the primary control — the caller is responsible for
 * passing a name. This exists because "pass only a name" is a convention, and a
 * convention is one careless join away from becoming "pass the whole row".
 *
 * Digit runs of four or more are removed: that covers account numbers (10), phone
 * numbers (11), BVNs and NINs (11), and card fragments, none of which belong in a
 * prompt. Anything containing an `@` is dropped entirely rather than trimmed, because a
 * partial email is still an identifier and there is no legitimate reason for one here.
 */
export function sanitiseCounterparty(raw: string | null | undefined): string {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  if (value.includes("@")) return "";
  const withoutDigitRuns = value.replace(/\d{4,}/g, "").replace(/\s{2,}/g, " ").trim();
  // A label that was ONLY digits is now empty, which is the right answer: an account
  // number is not a counterparty name.
  if (!withoutDigitRuns || withoutDigitRuns === "·") return "";
  return withoutDigitRuns.length > 80 ? `${withoutDigitRuns.slice(0, 80)}…` : withoutDigitRuns;
}

/** Types that move money between the customer's own pockets, not in or out. */
const INTERNAL_TRANSFER_TYPES = new Set([
  "card_funding",
  "card_withdrawal",
  "vault_deposit",
  "vault_withdrawal",
  "vault_maturity",
]);

const CREDIT_TYPES = new Set(["topup", "credit", "transfer_in"]);

function isCredit(tx: TransactionLike): boolean {
  if (String(tx.direction ?? "").toUpperCase() === "CREDIT") return true;
  return CREDIT_TYPES.has(String(tx.type ?? ""));
}

/**
 * Free text the customer wrote, trimmed and capped.
 *
 * Notes are the only customer-authored content in the context. The length cap is
 * a prompt-injection and cost control: a very long note is either an attempt to
 * push instructions into the prompt or an accident, and neither deserves a
 * thousand tokens. Redaction of anything account-like happens centrally in
 * AIService.
 */
function safeNote(tx: TransactionLike): string {
  const raw = (tx.note ?? tx.transferNote ?? "").toString().trim();
  return raw.length > 120 ? `${raw.slice(0, 120)}…` : raw;
}

function formatDate(value: Date | string | null | undefined): string {
  if (!value) return "unknown date";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "unknown date";
  return date.toISOString().slice(0, 10);
}

export function buildFinancialContext(params: {
  balance: unknown;
  currency?: string;
  periodLabel: string;
  transactions: TransactionLike[];
  /** How many transactions to list individually. Totals always use them all. */
  recentLimit?: number;
  /** "Now", so the named-period totals can be computed. Defaults to the clock. */
  now?: Date;
}): FinancialContext {
  const currency = params.currency ?? "NGN";
  const balance = Number(params.balance) || 0;
  const now = params.now ?? new Date();

  let totalIncome = 0;
  let totalExpenses = 0;
  const byCategory = new Map<string, number>();
  let largest: FinancialContext["largestTransaction"];

  for (const tx of params.transactions) {
    const amount = Math.abs(Number(tx.amount) || 0);
    if (amount === 0) continue;

    // Internal movements are excluded from income and expenses: counting a
    // wallet-to-card funding as spending tells the customer they spent money
    // that is still theirs.
    if (INTERNAL_TRANSFER_TYPES.has(String(tx.type ?? ""))) continue;

    if (isCredit(tx)) {
      totalIncome += amount;
    } else {
      totalExpenses += amount;
      const category = tx.type || "other";
      byCategory.set(category, (byCategory.get(category) ?? 0) + amount);
    }

    if (!largest || amount > largest.amount) {
      largest = { amount, type: tx.type || "unknown", description: safeNote(tx) };
    }
  }

  const spendingByCategory = Array.from(byCategory.entries())
    .map(([category, total]) => ({ category, total }))
    .sort((a, b) => b.total - a.total);

  const recentTransactions = params.transactions
    .slice(0, params.recentLimit ?? 20)
    .map((tx) => ({
      type: tx.type || "unknown",
      amount: Math.abs(Number(tx.amount) || 0),
      direction: isCredit(tx) ? ("in" as const) : ("out" as const),
      note: safeNote(tx),
      status: String(tx.status ?? "unknown"),
      date: formatDate(tx.createdAt),
      // Empty string rather than omitted, so the model sees a consistent shape and does
      // not have to reason about a missing key meaning something different from a blank.
      counterparty: sanitiseCounterparty(tx.counterparty),
    }));

  return {
    currency,
    balance,
    periodLabel: params.periodLabel,
    transactionCount: params.transactions.length,
    totalIncome,
    totalExpenses,
    spendingByCategory,
    largestTransaction: largest,
    recentTransactions,
    asOf: {
      iso: now.toISOString(),
      date: lagosDateString(now),
      human: lagosHumanTimestamp(now),
    },
    periods: buildPeriodTotals(params.transactions, now),
  };
}

/**
 * Spend and income for each named period, computed here rather than by the model.
 *
 * A language model given a list of dates and no clock cannot answer "how much did
 * I spend this week?" — and when it tries, it does date arithmetic badly. These are
 * exact sums over the same rows, using the same boundaries the labels describe, so
 * Fin only has to read a number out.
 *
 * `complete: false` marks a period that has not finished yet, which is what stops
 * Fin comparing a half-finished month against a whole one and announcing that
 * spending has fallen.
 */
function buildPeriodTotals(transactions: TransactionLike[], now: Date): PeriodTotals[] {
  const p = namedPeriods(now);
  const windows: Array<{ window: PeriodWindow; complete: boolean }> = [
    { window: p.today, complete: false },
    { window: p.thisWeek, complete: false },
    { window: p.lastWeek, complete: true },
    { window: p.thisMonth, complete: false },
    { window: p.lastMonth, complete: true },
    /*
     * Rolling windows are always exactly as long as they claim and always end now, so
     * they are complete by construction — there is no partial period for Fin to warn
     * about. See the note in finPeriods.namedPeriods for why they exist at all.
     */
    { window: p.last7Days, complete: true },
    { window: p.last30Days, complete: true },
  ];

  return windows.map(({ window, complete }) => {
    let income = 0;
    let expenses = 0;
    let count = 0;
    const categories = new Map<string, number>();

    for (const tx of transactions) {
      const at = tx.createdAt instanceof Date ? tx.createdAt : new Date(String(tx.createdAt ?? ""));
      if (Number.isNaN(at.getTime())) continue;
      if (at < window.from || at >= window.to) continue;

      const amount = Math.abs(Number(tx.amount) || 0);
      if (amount === 0) continue;
      // Same exclusion as the headline totals: moving money between the
      // customer's own pockets is not spending.
      if (INTERNAL_TRANSFER_TYPES.has(String(tx.type ?? ""))) continue;

      count += 1;
      if (isCredit(tx)) {
        income += amount;
      } else {
        expenses += amount;
        const category = tx.type || "other";
        categories.set(category, (categories.get(category) ?? 0) + amount);
      }
    }

    return {
      label: window.label,
      from: lagosDateString(window.from),
      to: lagosDateString(new Date(window.to.getTime() - 1)),
      income,
      expenses,
      transactionCount: count,
      complete,
      /*
       * Per-period categories, computed here for the same reason the totals are.
       *
       * Asked to "break that down by category", the deployed assistant had the
       * weekly TOTAL but no weekly categories — so it tried to derive them from the
       * transaction list, got a figure wrong, wrote "let me be precise", and
       * re-listed everything. The rambling was a symptom: it was doing arithmetic it
       * should never have been asked to do. Given the breakdown, there is nothing to
       * derive.
       */
      categories: Array.from(categories.entries())
        .map(([category, total]) => ({ category, total }))
        .sort((a, b) => b.total - a.total)
        // Five, matching the list cap in the voice standard: a breakdown is a
        // summary, and handing over twenty categories invites a transcript.
        .slice(0, 5),
    };
  });
}
