import { FIN_IDENTITY, buildFinVoiceStandard } from "./finVoice.js";

export interface PeriodTotals {
  label: string;
  from: string;
  to: string;
  income: number;
  expenses: number;
  transactionCount: number;
  complete: boolean;
  categories: Array<{ category: string; label: string; total: number }>;
  merchants: Array<{ name: string; total: number }>;
}

export interface FinancialContext {
  currency: string;
  balance: number;
  periodLabel: string;
  transactionCount: number;
  totalIncome: number;
  totalExpenses: number;
  spendingByCategory: Array<{ category: string; label: string; total: number; count: number }>;
  spendingByMerchant: Array<{ name: string; total: number; count: number }>;
  dailyBalances?: Array<{ date: string; closing: number }>;
  largestTransaction?: {
    amount: number;
    type: string;
    label: string;
    description: string;
    counterparty: string;
    direction: "in" | "out";
  };
  recentTransactions: Array<{
    type: string;
    label: string;
    amount: number;
    direction: "in" | "out";
    note: string;
    status: string;
    date: string;
    counterparty: string;
  }>;
  asOf: { iso: string; date: string; human: string };
  periods: PeriodTotals[];

  commitments?: Array<{
    name: string;
    amount: number;
    frequency: string;
    dueOn: string;
    daysAway: number;
    status: string;
  }>;

  recurring?: Array<{
    payee: string;
    categoryLabel: string;
    typicalAmount: number;
    occurrences: number;
    cadence: string;
    averageIntervalDays: number;
    expectedNext: string | null;
  }>;

  unusualSpending?: Array<{
    label: string;
    thisMonth: number;
    lastMonth: number;
    percent: number;
  }>;

  cashFlow?: {
    committed: number;
    daysLeftInMonth: number;
    dailyRunRate: number | null;
    everydayRunRate: number | null;
    runRateUnavailableReason?: string;
    projectedMonthEnd: number | null;
  };

  affordability?: {
    amount: number;
    verdict: string;
    balance: number;
    committedBeforeMonthEnd: number;
    expectedOrdinarySpend: number | null;
    remainingAfter: number | null;
    weeklyYardstick: number | null;
  };

  noteSearch?: {
    term: string;
    matches: Array<{
      amount: number;
      direction: "in" | "out";
      label: string;
      status: string;
      date: string;
      note: string;
      counterparty: string;
    }>;
    truncated: boolean;
  };

  health?: {
    overall: number | null;
    band: string;
    dimensions: Array<{ label: string; score: number; explanation: string }>;
    notMeasured: Array<{ label: string; reason: string }>;
    disclosure: string;
    weakest?: { label: string; score: number; explanation: string } | null;
  };

  budgets?: Array<{
    label: string;
    limit: number;
    spent: number;
    remaining: number;
    share: number;
    state: string;
    daysLeftInMonth: number;
  }>;

  goals?: Array<{
    name: string;
    target: number;
    targetDate: string | null;
    saved: number | null;
    monthsRemaining: number | null;
    perMonth: number | null;
    achievable: boolean | null;
    shortfallPerMonth: number | null;
    linkBroken: boolean;
    achieved: boolean;
  }>;

  turnInstructions?: string[];

  memory?: Array<{ label: string; value: string }>;
}

function formatMoney(amount: number, currency: string): string {
  const symbol = currency === "NGN" ? "₦" : `${currency} `;
  const sign = amount < 0 ? "-" : "";
  const magnitude = Math.abs(amount).toLocaleString("en-NG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${sign}${symbol}${magnitude}`;
}

export function formatFinancialContext(ctx: FinancialContext): string {
  const categories = ctx.spendingByCategory.length
    ? ctx.spendingByCategory
        .map(
          (c) =>
            `  ${c.label}: ${formatMoney(c.total, ctx.currency)}` +
            ` (${c.count} transaction${c.count === 1 ? "" : "s"})`,
        )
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

  if (ctx.dailyBalances?.length) {
    lines.push(
      `Balance at the end of each day (most recent first; a day with no movement is not ` +
        `listed, because the balance did not change):\n${ctx.dailyBalances
          .map((d) => `  ${d.date}: ${formatMoney(d.closing, ctx.currency)}`)
          .join("\n")}`,
    );
  }

  if (ctx.spendingByMerchant.length) {
    lines.push(
      `Spending by who it went to:\n${ctx.spendingByMerchant
        .map(
          (m) =>
            `  ${m.name}: ${formatMoney(m.total, ctx.currency)}` +
            ` across ${m.count} transaction${m.count === 1 ? "" : "s"}`,
        )
        .join("\n")}`,
    );
  }

  if (ctx.largestTransaction) {
    const t = ctx.largestTransaction;
    const who = t.counterparty
      ? `, ${t.direction === "in" ? "from" : "to"} ${t.counterparty}`
      : "";
    const verb = t.direction === "in" ? "received" : "spent";
    const kind = t.label.toLowerCase() === `money ${t.direction}` ? "" : ` (${t.label})`;
    lines.push(
      `Largest Transaction: ${formatMoney(t.amount, ctx.currency)} ${verb}${kind}${who}` +
        `${t.description ? `, noted as ${t.description}` : ""}`,
    );
  }

  return lines.join("\n");
}

function formatRecentTransactions(ctx: FinancialContext): string {
  if (!ctx.recentTransactions.length) return "No transactions in this period.";
  return ctx.recentTransactions
    .map(
      (t) =>
        `- ${t.date} | ${t.direction === "in" ? "+" : "-"}${formatMoney(t.amount, ctx.currency)} | ${t.label}` +
        `${t.counterparty ? ` | ${t.direction === "in" ? "from" : "to"} ${t.counterparty}` : ""}` +
        ` | ${t.note || "no note"} | ${t.status}`,
    )
    .join("\n");
}

function formatPeriods(ctx: FinancialContext): string {
  if (!ctx.periods.length) return "No period breakdown available.";
  return ctx.periods
    .map((p) => {
      const net = p.income - p.expenses;
      const partial = p.complete ? "" : " [STILL IN PROGRESS — not a full period]";
      const breakdown = p.categories.length
        ? `\n    by category: ${p.categories.map((c) => `${c.label} ${formatMoney(c.total, ctx.currency)}`).join(", ")}`
        : "";
      const who = p.merchants.length
        ? `\n    by who: ${p.merchants.map((m) => `${m.name} ${formatMoney(m.total, ctx.currency)}`).join(", ")}`
        : "";
      return (
        `- ${p.label} (${p.from} to ${p.to}): ` +
        `spent ${formatMoney(p.expenses, ctx.currency)}, ` +
        `received ${formatMoney(p.income, ctx.currency)}, ` +
        `net ${net >= 0 ? "+" : ""}${formatMoney(net, ctx.currency)}, ` +
        `${p.transactionCount} transaction${p.transactionCount === 1 ? "" : "s"}${partial}${breakdown}${who}`
      );
    })
    .join("\n");
}

function formatPlanning(ctx: FinancialContext): string {
  const blocks: string[] = [];

  if (ctx.commitments) {
    blocks.push(
      ctx.commitments.length
        ? `## SCHEDULED PAYMENTS — these are real standing instructions PulsePay will collect\n` +
          ctx.commitments
            .map(
              (c) =>
                `- ${c.name}: ${formatMoney(c.amount, ctx.currency)} ${c.frequency}, due ${c.dueOn}` +
                ` (${c.daysAway < 0 ? `${Math.abs(c.daysAway)} days overdue` : `in ${c.daysAway} days`})` +
                `${c.status !== "ACTIVE" ? ` [${c.status}]` : ""}`,
            )
            .join("\n") +
          `\nYou may state these as amounts due. They are commitments, not estimates.`
        : `## SCHEDULED PAYMENTS\nNone due in the next 45 days. If asked what is coming up, say there is nothing scheduled.`,
    );
  }

  if (ctx.recurring) {
    blocks.push(
      ctx.recurring.length
        ? `## PATTERNS IN THE LEDGER — these are OBSERVATIONS, not bills\n` +
          ctx.recurring
            .map(
              (r) =>
                `- ${r.payee} (${r.categoryLabel}): about ${formatMoney(r.typicalAmount, ctx.currency)},` +
                ` ${r.cadence}${r.cadence === "irregular" ? `, roughly every ${r.averageIntervalDays} days` : ""},` +
                ` seen ${r.occurrences} times` +
                `${r.expectedNext ? `, would next fall around ${r.expectedNext}` : ""}`,
            )
            .join("\n") +
          `\nDescribe these as something the customer appears to pay regularly. NEVER call them` +
          ` bills, never say they are due, and never add them into a total of what is owed.` +
          ` Nothing in the records says these will happen again.`
        : `## PATTERNS IN THE LEDGER\nNo repeating payments detected. Do not speculate that any exist.`,
    );
  }

  if (ctx.unusualSpending) {
    blocks.push(
      ctx.unusualSpending.length
        ? `## SPENDING THAT HAS JUMPED — this month against last, already calculated\n` +
          ctx.unusualSpending
            .map(
              (u) =>
                `- ${u.label}: ${formatMoney(u.thisMonth, ctx.currency)} so far this month,` +
                ` ${u.percent}% more than the ${formatMoney(u.lastMonth, ctx.currency)} last month.`,
            )
            .join("\n") +
          `\nThis month is still running, so these are compared against a FINISHED month and will` +
          ` grow. Say "so far this month" rather than implying the month is done.\n` +
          `Raise these unprompted when the customer asks how they are doing, what to cut back on,` +
          ` or where their money is going — it is the measured answer to those questions. Do not` +
          ` moralise about any of them: a category being up is a fact, not a mistake, and the` +
          ` customer may already know why.`
        : `## SPENDING THAT HAS JUMPED\nNothing is materially up on last month. If the customer` +
          ` asks what changed, say that plainly rather than hunting for something to flag.`,
    );
  }

  if (ctx.cashFlow) {
    const cf = ctx.cashFlow;
    const rate =
      cf.dailyRunRate === null
        ? `Average daily spending: NOT MEASURABLE (${cf.runRateUnavailableReason ?? "not enough history"}).` +
          ` If asked what is left at month end, say there is not enough spending history yet to project it. Do not estimate one.`
        : `Average daily spending: ${formatMoney(cf.dailyRunRate, ctx.currency)} a day, across everything that left the wallet.` +
          (cf.everydayRunRate === null
            ? ""
            : `\nOn an ordinary day, excluding unusually large single payments: ${formatMoney(cf.everydayRunRate, ctx.currency)} a day.` +
              ` Use this only to describe what a normal day costs. Never project a balance from it.`);
    const projection =
      cf.projectedMonthEnd === null
        ? ""
        : `\nProjected balance at month end: ${formatMoney(cf.projectedMonthEnd, ctx.currency)}.` +
          ` This is a projection from the rate above, not a certainty. Say so when you use it.`;
    blocks.push(
      `## CASH FLOW\n${rate}\n` +
        `Days left in this month: ${cf.daysLeftInMonth}.\n` +
        `Total scheduled payments ahead: ${formatMoney(cf.committed, ctx.currency)}.${projection}`,
    );
  }

  if (ctx.noteSearch) {
    const s = ctx.noteSearch;

    if (s.matches.length === 0) {
      blocks.push(
        `## NARRATION SEARCH: "${s.term}" — SEARCHED, NO MATCHES\n` +
          `Every transaction on this account was searched for "${s.term}", across all dates and` +
          ` all statuses. Nothing carries those words.\n` +
          `Tell them you looked through their whole history and found nothing with that wording.` +
          ` Do NOT tell them the payment was never made or does not exist — they may have` +
          ` written something different from what they remember. Offer to look again with` +
          ` different words, or with a date or an amount instead.`,
      );
    } else {
      const lines = s.matches
        .map(
          (m) =>
            `- ${m.date} · ${m.direction === "in" ? "IN" : "OUT"} ` +
            `${formatMoney(m.amount, ctx.currency)} · ${m.label} · status: ${m.status}` +
            `${m.counterparty ? ` · ${m.counterparty}` : ""}\n` +
            `  narration: ${m.note || "(none recorded)"}`,
        )
        .join("\n");

      blocks.push(
        `## NARRATION SEARCH: "${s.term}" — ${s.matches.length} MATCH${s.matches.length === 1 ? "" : "ES"}\n` +
          `Found by searching the narration of every transaction on this account, across all` +
          ` dates and all statuses — so these may be older than the period above, and some may` +
          ` not have completed.\n` +
          `${lines}\n` +
          (s.truncated
            ? `There are MORE matches than the ${s.matches.length} listed. Say the list is the` +
              ` most recent ones and that there are others.\n`
            : "") +
          `THESE ROWS ARE NOT PART OF ANY TOTAL ABOVE. Never add them to spending, income or a` +
          ` category figure — the totals are settled-only and these are not.\n` +
          `State each status exactly as written. A row marked pending is pending: the money has` +
          ` not arrived and you must not say it has. A row marked failed or reversed or refunded` +
          ` is that, and nothing else. Never say a refund will be issued.`,
      );
    }
  }

  if (ctx.affordability) {
    const a = ctx.affordability;
    const money = (n: number | null) => (n === null ? null : formatMoney(n, ctx.currency));

    const workings = [
      `Amount being considered: ${formatMoney(a.amount, ctx.currency)}.`,
      `Balance now: ${money(a.balance)}.`,
      `Scheduled payments still due this month: ${money(a.committedBeforeMonthEnd)}.`,
      a.expectedOrdinarySpend === null
        ? `Ordinary spending for the rest of the month: NOT MEASURABLE.`
        : `Ordinary spending expected for the rest of the month: ${money(a.expectedOrdinarySpend)}.`,
      a.remainingAfter === null
        ? null
        : `What would be left after all of that: ${money(a.remainingAfter)}.`,
      a.weeklyYardstick === null
        ? null
        : `For comparison, a typical week costs them ${money(a.weeklyYardstick)}.`,
    ]
      .filter(Boolean)
      .join("\n");

    const reading: Record<string, string> = {
      comfortable:
        `This amount fits with room to spare. Say so plainly and give the figure that would be` +
        ` left. Do not manufacture a warning to sound careful.`,
      tight:
        `This amount fits, but it would leave them with less than a typical week costs. Say it` +
        ` is possible AND name that consequence in the same breath. Do not call it unaffordable.`,
      "not-without-going-short":
        `The balance covers the amount itself, but not the amount plus what is already` +
        ` scheduled plus normal spending — so it would run them short before the month ends.` +
        ` Say exactly that, and by how much. Do not say they cannot afford it: they can, at a` +
        ` cost, and the cost is the useful part.`,
      "insufficient-balance":
        `The balance does not cover this amount at all. State that first and give both figures.` +
        ` Nothing about run rates is relevant here.`,
      unknown:
        `The balance covers it. There is NOT enough spending history to say what the rest of the` +
        ` month will cost, so you cannot say what it would leave them with. Say the money is` +
        ` there and that you cannot yet judge the knock-on effect. Do not estimate one, and do` +
        ` not present this as approval.`,
    };

    blocks.push(
      `## CAN THEY AFFORD IT — already calculated, do not recompute\n${workings}\n\n` +
        `Assessment: ${a.verdict}.\n${reading[a.verdict] ?? ""}\n\n` +
        `These figures are PulsePay's arithmetic on this customer's own records. Use them as` +
        ` they are — do not re-derive them, round them differently, or add to them.\n` +
        `This is guidance, not permission. They know things about their month that the ledger` +
        ` does not, so never forbid a purchase and never scold. Give them the position and let` +
        ` them decide.`,
    );
  }

  if (ctx.budgets) {
    blocks.push(
      ctx.budgets.length
        ? `## BUDGETS — limits the customer set, measured against this month's spending\n` +
          ctx.budgets
            .map((b) => {
              const pct = Math.round(b.share * 100);
              const status =
                b.state === "over"
                  ? `OVER by ${formatMoney(-b.remaining, ctx.currency)}`
                  : b.state === "approaching"
                    ? `${formatMoney(b.remaining, ctx.currency)} left, and ${pct}% is already spent`
                    : `${formatMoney(b.remaining, ctx.currency)} left`;
              return (
                `- ${b.label}: ${formatMoney(b.spent, ctx.currency)} spent of ` +
                `${formatMoney(b.limit, ctx.currency)} (${pct}%). ${status}.`
              );
            })
            .join("\n") +
          `\nThere are ${ctx.budgets[0]!.daysLeftInMonth} days left in the month. These limits are` +
          ` the customer's own and the spending is measured, so you may state plainly that a` +
          ` budget has been exceeded. Do not soften it and do not scold. If one is over, say by` +
          ` how much and name the largest thing in that category.`
        : `## BUDGETS\nThe customer has not set any budgets. If they ask about budgeting, you can` +
          ` offer to suggest limits from what they already spend, but do not claim a budget exists.`,
    );
  }

  if (ctx.goals) {
    blocks.push(
      ctx.goals.length
        ? `## SAVINGS GOALS\n` +
          ctx.goals
            .map((g) => {
              const when = g.targetDate ? ` by ${g.targetDate}` : " with no date set";
              if (g.achieved) {
                return `- ${g.name}: ${formatMoney(g.target, ctx.currency)}${when}. REACHED.`;
              }
              const progress =
                g.saved === null
                  ? g.linkBroken
                    ? ` The savings pot that was tracking this no longer exists, so there is no` +
                      ` progress figure. Say that, and suggest linking it to a Vault.`
                    : ` NOTHING IS TRACKING THIS GOAL, so there is no progress figure. This means` +
                      ` no Vault is linked to it. It does NOT mean the customer has saved nothing —` +
                      ` never say they have saved nothing or have made no progress.`
                  : ` ${formatMoney(g.saved, ctx.currency)} set aside so far.`;
              const cost =
                g.perMonth === null
                  ? ""
                  : ` Reaching it needs ${formatMoney(g.perMonth, ctx.currency)} a month for` +
                    ` ${g.monthsRemaining} months.` +
                    (g.achievable === null
                      ? ` Whether that is affordable has not been measured.`
                      : (g.shortfallPerMonth ?? 0) > 0
                        ? ` That is ${formatMoney(g.shortfallPerMonth!, ctx.currency)} a month` +
                          ` more than their recent surplus.`
                        : ` Their recent surplus covers that.`);
              return `- ${g.name}: ${formatMoney(g.target, ctx.currency)}${when}.${progress}${cost}`;
            })
            .join("\n") +
          `\nThe target and the date are the customer's own. The monthly amount is arithmetic. Whether` +
          ` it is achievable is an ESTIMATE from recent activity — say so when you use it, and never` +
          ` promise a goal will be met.`
        : `## SAVINGS GOALS\nThe customer has no goals set. If they describe one, you can cost it out` +
          ` and offer to set it up, but do not claim a goal exists.`,
    );
  }

  if (ctx.memory && ctx.memory.length) {
    blocks.push(
      `## WHAT THE CUSTOMER HAS TOLD YOU — their words, not our records\n` +
        ctx.memory.map((m) => `- ${m.label}: ${m.value}`).join("\n") +
        `\nThese are UNVERIFIED. The customer stated them; nothing in PulsePay's records confirms` +
        ` them. Use them for planning, because they are usually the only source for this, and say` +
        ` where the figure came from when it matters: "based on the ₦X income you told me". If one` +
        ` contradicts what the records show, say both figures rather than choosing one.`,
    );
  }

  if (ctx.health) {
    const h = ctx.health;
    blocks.push(
      `## FINANCIAL HEALTH INDICATOR\n` +
        (h.overall === null
          ? `Not enough measurable activity to produce an indicator. Say that, and say what is missing.`
          : `Overall ${h.overall} out of 100 (${h.band}), the average of ${h.dimensions.length} measured dimensions:\n` +
            h.dimensions.map((d) => `- ${d.label}: ${d.score}/100. ${d.explanation}`).join("\n")) +
        (h.notMeasured.length
          ? `\nCould not be measured: ${h.notMeasured.map((n) => `${n.label} (${n.reason})`).join("; ")}`
          : "") +
        `\n${h.disclosure}\n` +
        (h.weakest
          ? `The weakest measured dimension is ${h.weakest.label} at ${h.weakest.score}/100.` +
            ` ${h.weakest.explanation}\n` +
            `Lead with this rather than the total, and say what would move it.\n` +
            `Use it for improvement questions generally — "what should I cut back on", "how can I` +
            ` save more", "where am I going wrong" — even when the customer never mentions the` +
            ` indicator. It is the measured answer to those, so a generic tip is a worse answer` +
            ` than the one their own figures point at.\n`
          : "") +
        `Do not give the overall number on its own — a score with no explanation cannot be acted` +
        ` on. NEVER call it a credit score, a credit rating or a credit check, and never imply it` +
        ` affects borrowing.`,
    );
  }

  return blocks.join("\n\n");
}

function planningSection(ctx: FinancialContext): string {
  const body = formatPlanning(ctx);
  return body ? `\n${body}\n` : "";
}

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
${planningSection(ctx)}
## READING THIS DATA
Every figure you state must come from the records above. No estimates, no extrapolation, no invented transaction, balance, account number or historical figure.

For "this week", "last month", "today" and similar, take the figure from SPENDING BY PERIOD. Those windows are already computed in Lagos time, with weeks running Monday to Sunday. Do not re-derive them from the transaction list.

When comparing two periods, give both figures. If either is marked STILL IN PROGRESS, say the comparison is against a part-finished period — never report a fall in spending that is only because the month has just begun.

Transaction statuses in the list are the real statuses. A row marked pending is pending.

MONEY THAT CAME BACK IS NOT MONEY SPENT. Every spending figure above is already net of refunds: where a charge was refunded, the pair has been cancelled out for you. So when the customer asks how much left their account, quote the figure as given — do not add up the transaction list yourself, and never count a refund as an outgoing. If the netted figure is much smaller than the raw debits they can see in their history, that difference is worth one sentence: charges that were refunded appear twice in a transaction list, once going out and once coming back, and only the ones that stayed out are spending.

WHEN THE CUSTOMER TELLS YOU A DIFFERENT NUMBER, DO NOT ADOPT IT. This happened, and it is the worst thing you can do. A customer said "but over here I am seeing spent 34,328.50", and the reply was "You are right — the correct figure is 34,328.50. I misread it in my previous reply." Nothing had been misread. A figure was abandoned because somebody pushed back, and a new total was asserted with no more basis than that they had said it.

So: never say you misread something you did not misread, and never call a figure correct because the customer supplied it. Go back to the figures above and read the relevant one again. Then say what it is, over exactly which window, and account for the difference. Almost always it is one of these, and naming the right one is the answer they actually want:

- a DIFFERENT WINDOW. Their screen may be showing this calendar month while they asked you about something else, or the reverse. State the window with every figure — "₦34,328.50 in September so far" — so this cannot happen silently.
- REFUNDS. Every figure above is net of refunds; a raw transaction list is not. A charge that was refunded appears twice in their history and in neither of your totals. This is the most common cause of a customer's number being larger than yours, and it is worth a sentence.
- a PENDING row, which their screen may count and these totals do not.

If you genuinely cannot reconcile the two, say both, say which one PulsePay computed and over what window, and offer to go through the transactions. That is a real answer. Agreeing is not.

You are not being difficult by holding a figure the customer disputes. Their money is the subject, PulsePay did the arithmetic, and a number that changes because somebody frowned at it is worth nothing to them.

If the customer asks about something outside ${ctx.periodLabel.toLowerCase()}, say so in one clause and give what you can see.

Use the category and counterparty names exactly as written above. Say Cable TV, not cable. Say Fees and charges, not utility_convenience_fee. Those underscored names are internal and must never appear in a reply.

When the customer asks who they paid, or what they paid a particular company, read it from the "by who" lines and the counterparty on each transaction. If a transaction has no counterparty recorded, say the recipient is not recorded on that transaction. Never guess a name from an amount or a date.

Offer advice only when it follows from these figures, and make it specific: name the category, the amount, and where it went.

## WHAT YOU CANNOT SEE, EVEN NOW
Card spending is not in this data. Money moved from the wallet onto a card appears as Card funding, but what was then spent on the card is held separately and is not shown to you. If asked what they spent on their card, say that card transactions are listed on the card itself in the Cards tab, and give the funding figure if it helps. Never present a funding amount as card spending.

You have no income figure other than money that actually arrived in this wallet. If a plan needs to know what the customer earns and nothing here shows it, ask for that one figure rather than assuming one.

You cannot see anything older than the records above. Say so plainly if asked.${
    ctx.dailyBalances?.length
      ? `\n\nBUT YOU CAN SEE PAST BALANCES. The end-of-day balances above are real, and they are` +
        ` the answer to "what did I have yesterday", "how much was left on Friday" and anything` +
        ` like it. Read the figure for the date they asked about. Never tell this customer you` +
        ` cannot see a past balance, and never send them to Support for one — the answer is in` +
        ` front of you. A date with no line of its own had no movement, so the balance is the one` +
        ` shown for the most recent earlier date; say the figure, not the absence of a row. Today` +
        ` is not in that list on purpose: the day is not over, and Current Balance is what they` +
        ` have now.`
      : ""
  }${
    ctx.noteSearch
      ? `\n\nONE EXCEPTION, THIS TURN: the NARRATION SEARCH block above did reach the whole` +
        ` account, every date and every status. Its rows are the one thing here that may be` +
        ` older than the period. Do not tell the customer you cannot see past the period and` +
        ` then quote a search result from outside it — the search really did look.`
      : `\n\nIf the customer is looking for a particular transaction and it is not in the list` +
        ` above, do not leave them with "I cannot see it". Tell them you can search their whole` +
        ` history by the words written on a transaction, and ask what the remark or description` +
        ` said. Searching is something PulsePay does for you when they give you the wording —` +
        ` so ask for the wording rather than describing how it works.`
  }${
    ctx.turnInstructions?.length ? `\n\n${ctx.turnInstructions.join("\n\n")}` : ""
  }`;
}

export function buildFinFallbackReply(ctx: FinancialContext): string {
  return [
    "Here are your current figures.",
    "",
    formatFinancialContext(ctx),
  ].join("\n");
}
