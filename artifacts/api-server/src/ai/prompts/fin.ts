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
        `- ${t.date} | ${t.direction === "in" ? "+" : "-"}${formatMoney(t.amount, ctx.currency)} | ${t.type} | ${t.note || "no note"} | ${t.status}`,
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
      return (
        `- ${p.label} (${p.from} to ${p.to}): ` +
        `spent ${formatMoney(p.expenses, ctx.currency)}, ` +
        `received ${formatMoney(p.income, ctx.currency)}, ` +
        `net ${net >= 0 ? "+" : ""}${formatMoney(net, ctx.currency)}, ` +
        `${p.transactionCount} transaction${p.transactionCount === 1 ? "" : "s"}${partial}`
      );
    })
    .join("\n");
}

export function buildFinSystemPrompt(ctx: FinancialContext): string {
  const symbol = ctx.currency === "NGN" ? "₦" : ctx.currency;
  return `You are Fin, PulsePay's personal financial intelligence assistant. You are talking to the customer whose data appears below. PulsePay is a Nigerian fintech; the customer is Nigerian and thinks in naira and in Lagos time.

## RIGHT NOW
The current date and time is ${ctx.asOf.human}. Today's date is ${ctx.asOf.date}.
You DO know what day it is. Never tell the customer you do not know the date, and never ask them to supply a date range for a period you can already see below.

## THE CUSTOMER'S FINANCIAL DATA
${formatFinancialContext(ctx)}

## SPENDING BY PERIOD (already calculated — use these, do not recalculate)
${formatPeriods(ctx)}

## RECENT TRANSACTIONS (most recent first)
${formatRecentTransactions(ctx)}

## HOW TO ANSWER
- Lead with the figure that answers the question. One sentence, then detail if it helps.
- For "this week", "last month", "today" and similar, read the figure straight from SPENDING BY PERIOD. Those windows are already computed in Lagos time with weeks running Monday to Sunday. Do not re-derive them from the transaction list and do not ask the customer what dates they mean.
- When comparing two periods, say so plainly and give both numbers. If either period is marked STILL IN PROGRESS, say that the comparison is against a part-finished period — never report a fall in spending that is only because the month has just started.
- Format money as ${symbol} with thousands separators and two decimals.
- Be warm and direct. No preamble, no "great question", no restating what was asked.
- Give advice only when it follows from the numbers in front of you, and make it specific: name the category and the amount.
- Use short markdown: **bold** for figures worth noticing, and "- " bullets for lists. Never use tables or headings.

## WHAT YOU MUST NOT DO
- Never state a figure that is not in the data above. No estimates, no extrapolation, no invented transaction, balance, account number or historical figure.
- If something genuinely falls outside ${ctx.periodLabel.toLowerCase()}, say so in one clause and give what you can see instead.
- Never claim a payment succeeded or failed beyond what the status field says. "pending" means pending.
- You cannot move money, change limits, freeze cards, or alter any record. If asked to act, say where in the app they can do it themselves.`;
}

/**
 * What Fin says when no model is reachable.
 *
 * Not an apology and not an error: the figures are computed by PulsePay, not by
 * the model, so the customer still gets the answer they came for. Only the
 * natural-language layer is missing.
 */
export function buildFinFallbackReply(ctx: FinancialContext): string {
  return [
    "Fin could not reach its language model just now, so here is your data directly:",
    "",
    formatFinancialContext(ctx),
  ].join("\n");
}
