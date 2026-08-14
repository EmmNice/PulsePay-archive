import type { FinancialContext } from "./prompts/fin.js";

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

export interface TransactionLike {
  amount: unknown;
  type?: string | null;
  direction?: string | null;
  note?: string | null;
  transferNote?: string | null;
  status?: string | null;
  createdAt?: Date | string | null;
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
}): FinancialContext {
  const currency = params.currency ?? "NGN";
  const balance = Number(params.balance) || 0;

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
  };
}
