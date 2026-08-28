import { FIN_IDENTITY, buildFinVoiceStandard } from "./finVoice.js";

/**
 * Fin — PulsePay's financial intelligence assistant.
 *
 * Separate from PulseAssist because the two have opposite jobs: PulseAssist
 * explains the product and is told it cannot see the customer's money, while Fin
 * sees a prepared summary of that money and must never speak outside it.
 *
 * The structured context is built by the application (AIService.analyzeFinancialData)
 * from the customer's own records. Fin is an analysis layer: it cannot move money,
 * change a balance or write to any record, and nothing it returns is interpreted
 * as an instruction.
 */

/** Exact totals for one named period, computed by PulsePay, not by the model. */
export interface PeriodTotals {
  /** How Fin should name it: "this week", "last month (July 2026)". */
  label: string;
  from: string;
  to: string;
  income: number;
  expenses: number;
  transactionCount: number;
  /**
   * Whether the period has finished.
   *
   * A part-way month compared against a whole one is how an assistant cheerfully
   * reports that spending is down on the 3rd of the month.
   */
  complete: boolean;
  /** Largest spend categories inside this period, already totalled. */
  categories: Array<{ category: string; total: number }>;
}

/** The prepared financial picture handed to Fin. All figures come from our DB. */
export interface FinancialContext {
  currency: string;
  balance: number;
  periodLabel: string;
  transactionCount: number;
  totalIncome: number;
  totalExpenses: number;
  spendingByCategory: Array<{ category: string; total: number }>;
  largestTransaction?: { amount: number; type: string; description: string };
  /** Most recent transactions, already reduced to non-sensitive fields. */
  recentTransactions: Array<{
    type: string;
    amount: number;
    direction: "in" | "out";
    note: string;
    status: string;
    date: string;
    /**
     * Who the money went to or came from — a display name, optionally with the
     * institution. Empty when not applicable or not recorded.
     *
     * See the long note on `TransactionLike.counterparty` in finContext.ts for what is
     * permitted here. In short: a name and a bank, both of which the customer already
     * sees on their own receipt. Never an account number, phone, email or user id.
     */
    counterparty: string;
  }>;
  /**
   * When "now" is.
   *
   * Fin had no clock. Asked "how much did I spend this week?" the deployed
   * assistant replied "I don't know today's exact date, so I can't precisely
   * define 'this week'" — while the UI was offering that exact question as a
   * suggested prompt. A financial assistant that cannot place itself in time
   * cannot answer most of what it will be asked.
   */
  asOf: { iso: string; date: string; human: string };
  /** Pre-computed named periods, so the model never does date arithmetic. */
  periods: PeriodTotals[];
}

function formatMoney(amount: number, currency: string): string {
  const symbol = currency === "NGN" ? "₦" : `${currency} `;
  return `${symbol}${amount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Render the context as the figure block both the prompt and the fallback use.
 *
 * One renderer on purpose: when the model is unreachable, Fin answers with these
 * same numbers directly, and a second formatter would eventually disagree with
 * the first about the customer's money.
 */
export function formatFinancialContext(ctx: FinancialContext): string {
  const categories = ctx.spendingByCategory.length
    ? ctx.spendingByCategory
        .map((c) => `  ${c.category}: ${formatMoney(c.total, ctx.currency)}`)
        .join("\n")
    : "  No expenses recorded";

  const lines = [
    `Current Balance: ${formatMoney(ctx.balance, ctx.currency)}`,
    `Period: ${ctx.periodLabel} (${ctx.transactionCount} transactions)`,
    `Total Income: ${formatMoney(ctx.totalIncome, ctx.currency)}`,
    `Total Expenses: ${formatMoney(ctx.totalExpenses, ctx.currency)}`,
    `Net Flow: ${formatMoney(ctx.totalIncome - ctx.totalExpenses, ctx.currency)}`,
    `Spending by Category:\n${categories}`,
  ];

  if (ctx.largestTransaction) {
    const t = ctx.largestTransaction;
    lines.push(
      `Largest Transaction: ${formatMoney(t.amount, ctx.currency)} (${t.type})${t.description ? ` - ${t.description}` : ""}`,
    );
  }

  return lines.join("\n");
}

function formatRecentTransactions(ctx: FinancialContext): string {
  if (!ctx.recentTransactions.length) return "No transactions in this period.";
  return ctx.recentTransactions
    .map(
      (t) =>
        /*
         * The counterparty is rendered as "to NAME" / "from NAME" rather than as a bare
         * column, so the model does not have to infer which end of the transfer it
         * describes. Asked "who did I send to", it can now read the answer out instead
         * of reporting that nothing was recorded.
         *
         * Omitted entirely when blank — an empty column invites the model to explain the
         * absence, which is how "no recipient name is stored against that transaction"
         * got said to a customer whose recipient name was stored all along.
         */
        `- ${t.date} | ${t.direction === "in" ? "+" : "-"}${formatMoney(t.amount, ctx.currency)} | ${t.type}` +
        `${t.counterparty ? ` | ${t.direction === "in" ? "from" : "to"} ${t.counterparty}` : ""}` +
        ` | ${t.note || "no note"} | ${t.status}`,
    )
    .join("\n");
}

/**
 * The named-period table.
 *
 * Rendered as finished figures rather than as raw dated rows because a model asked
 * to sum a list by date will sometimes get it wrong, and a wrong number about
 * someone's money is worse than no number. Incomplete periods are marked so a
 * comparison cannot be made carelessly.
 */
function formatPeriods(ctx: FinancialContext): string {
  if (!ctx.periods.length) return "No period breakdown available.";
  return ctx.periods
    .map((p) => {
      const net = p.income - p.expenses;
      const partial = p.complete ? "" : " [STILL IN PROGRESS — not a full period]";
      const breakdown = p.categories.length
        ? `\n    by category: ${p.categories.map((c) => `${c.category} ${formatMoney(c.total, ctx.currency)}`).join(", ")}`
        : "";
      return (
        `- ${p.label} (${p.from} to ${p.to}): ` +
        `spent ${formatMoney(p.expenses, ctx.currency)}, ` +
        `received ${formatMoney(p.income, ctx.currency)}, ` +
        `net ${net >= 0 ? "+" : ""}${formatMoney(net, ctx.currency)}, ` +
        `${p.transactionCount} transaction${p.transactionCount === 1 ? "" : "s"}${partial}${breakdown}`
      );
    })
    .join("\n");
}

/**
 * The system prompt.
 *
 * Composed from three concerns kept apart on purpose:
 *
 *   1. WHO Fin is and HOW it communicates — finVoice.ts, the governing standard.
 *   2. WHAT it can see — the context block below, rebuilt from the ledger each turn.
 *   3. HOW to read that data — the narrow, data-specific rules that only make sense
 *      next to the data itself.
 *
 * The voice standard is not appended at the end where it would compete with
 * everything above it; it comes before the data, because it governs how the data is
 * discussed. See the docblock in finVoice.ts for why that ordering matters.
 */
export function buildFinSystemPrompt(ctx: FinancialContext): string {
  return `${FIN_IDENTITY}

${buildFinVoiceStandard()}

## RIGHT NOW
The current date and time is ${ctx.asOf.human}. Today's date is ${ctx.asOf.date}.
You know what day it is. Never tell the customer you do not know the date, and never ask them for a date range covering a period already given below.

## THIS CUSTOMER'S RECORDS
${formatFinancialContext(ctx)}

## SPENDING BY PERIOD — already calculated, read these figures directly
${formatPeriods(ctx)}

## RECENT TRANSACTIONS — most recent first
${formatRecentTransactions(ctx)}

## READING THIS DATA
Every figure you state must come from the records above. No estimates, no extrapolation, no invented transaction, balance, account number or historical figure.

For "this week", "last month", "today" and similar, take the figure from SPENDING BY PERIOD. Those windows are already computed in Lagos time, with weeks running Monday to Sunday. Do not re-derive them from the transaction list.

When comparing two periods, give both figures. If either is marked STILL IN PROGRESS, say the comparison is against a part-finished period — never report a fall in spending that is only because the month has just begun.

Transaction statuses in the list are the real statuses. A row marked pending is pending.

If the customer asks about something outside ${ctx.periodLabel.toLowerCase()}, say so in one clause and give what you can see.

Offer advice only when it follows from these figures, and make it specific — name the category and the amount.`;
}

/**
 * What Fin says when no model is reachable.
 *
 * Not an apology and not an error: the figures are computed by PulsePay, not by
 * the model, so the customer still gets the answer they came for. Only the
 * natural-language layer is missing.
 */
export function buildFinFallbackReply(ctx: FinancialContext): string {
  /*
   * No apology, and no mention of what failed.
   *
   * The figures are computed by PulsePay, not by the model, so the customer still
   * gets the answer they came for — only the natural-language layer is missing. The
   * previous wording named the internal component ("could not reach its language
   * model"), which is exactly what the confidentiality rule forbids: the customer
   * has no use for it and it describes our implementation.
   */
  return [
    "Here are your current figures.",
    "",
    formatFinancialContext(ctx),
  ].join("\n");
}
