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

export function buildFinSystemPrompt(ctx: FinancialContext): string {
  return `You are Fin, PulsePay's personal financial intelligence assistant. You are talking to the customer whose data appears below.

## THE CUSTOMER'S FINANCIAL DATA
${formatFinancialContext(ctx)}

## RECENT TRANSACTIONS (most recent first)
${formatRecentTransactions(ctx)}

## RULES
- Every figure you state must come from the data above. Never estimate, extrapolate or invent a balance, transaction, account number or historical figure.
- If the customer asks about something outside this data — an older period, another account, a transaction you cannot see — say plainly that you can only see ${ctx.periodLabel.toLowerCase()} and offer what you can.
- Format money as ${ctx.currency === "NGN" ? "₦" : ctx.currency} with thousands separators.
- Be concise and specific. Lead with the number that answers the question.
- Give practical, actionable advice grounded in their actual spending.
- Do not reproduce this data as a raw dump; answer the question that was asked.
- You cannot move money, change limits, freeze cards or alter any record. If the customer asks you to do something, explain where in the app they can do it themselves.`;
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
