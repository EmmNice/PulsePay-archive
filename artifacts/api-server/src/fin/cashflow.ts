/**
 * Cash flow, and whether something is affordable.
 *
 * ## What "can I afford ₦100,000?" actually asks
 *
 * Not "is my balance at least ₦100,000". Anybody can read their balance off the top of
 * the screen without asking. The question means: *if I spend this, am I still fine?* —
 * and answering it needs three things the balance alone does not carry:
 *
 *   1. What is already committed. A standing instruction due on Friday is money that has
 *      effectively left, even though the ledger has not moved yet.
 *   2. What ordinary life costs. Somebody who reliably spends ₦4,000 a day has ₦52,000 of
 *      real obligations in the next thirteen days that appear nowhere as a bill.
 *   3. What is left afterwards. "Yes, and you'd have ₦180,000" and "yes, and you'd have
 *      ₦900" are both technically yes, and one of them is terrible advice.
 *
 * So the verdict is never a bare yes. It is a number, with the deductions shown, so the
 * customer can disagree with the reasoning rather than having to trust a conclusion.
 *
 * ## Every figure here is arithmetic on recorded rows
 *
 * The run rate is measured, not assumed. The commitments come from the `subscriptions`
 * table. Nothing is extrapolated from a national average or a rule of thumb, and where
 * there is not enough history to measure something, the function says so instead of
 * substituting a default — a made-up baseline produces a confident answer with nothing
 * underneath it, which is the failure mode that matters most in this file.
 */

import {
  categorise,
  isSettled,
  netMoneyFlow,
  type CategorisableTransaction,
} from "./categorise.js";
import { type Commitment, committedTotal } from "./recurring.js";

const DAY_MS = 86_400_000;

/**
 * The fewest days of history from which a daily run rate means anything.
 *
 * Under a fortnight and a single large purchase dominates the average: one ₦80,000
 * transfer inside four days of history reads as ₦20,000 a day, which would then be
 * projected across the rest of the month as though it happened every day.
 */
export const MIN_RUN_RATE_DAYS = 14;

export interface RunRate {
  /**
   * Average daily spend across EVERYTHING that left the wallet.
   *
   * This is the figure used for projections and affordability. `null` when there is too
   * little history. See the docblock on `dailyRunRate` for why it is the all-in number and
   * not the tidier one below it.
   */
  perDay: number | null;
  /**
   * Average daily spend with unusually large single payments excluded.
   *
   * Answers a different question — "what does an ordinary day cost me" — and must never be
   * used to project a balance. Reported separately so the distinction is impossible to lose.
   */
  everydayPerDay: number | null;
  daysObserved: number;
  /** Total spend the all-in rate was computed from. */
  basis: number;
  /** What was set aside as one-off, so the difference between the two rates is inspectable. */
  oneOffTotal: number;
  /**
   * Why it could not be computed, when it could not. Present so the caller can say
   * "I don't have enough history yet" rather than silently reporting zero.
   */
  unavailableReason?: "insufficient-history" | "no-spending";
}

/**
 * Daily spending, measured two ways.
 *
 * ## Why the projection uses the all-in rate
 *
 * The first version of this function reported only a rate with outliers removed — anything
 * at or above four times the median transaction. Rendering an actual prompt showed what
 * that does to a realistic Nigerian month:
 *
 *     Ordinary daily spending: ₦1,088.33 a day
 *     about 316 days of cover
 *     Projected balance at month end: ₦207,735.00
 *
 * The customer had spent ₦660,650 over five weeks. The median transaction was ₦2,500,
 * because airtime top-ups are frequent and small, so the outlier threshold landed at
 * ₦10,000 — and that excluded the rent, the electricity bill and both large transfers. The
 * rate was computed almost entirely from airtime, and every figure derived from it was
 * wrong by an order of magnitude.
 *
 * The error direction is what makes this serious. An over-optimistic projection tells
 * somebody they will have ₦207,735 at month end when the truth is nearer ₦150,000, and a
 * customer who believes it overspends. Understating obligations is the dangerous direction,
 * so the projection and the affordability check use the ALL-IN rate.
 *
 * The trimmed rate is still computed, because "what does a normal day cost" is a real
 * question and rent is not part of the answer. It is returned under a name that says what it
 * is and is never used for a projection.
 */
export function dailyRunRate(
  txs: readonly CategorisableTransaction[],
  now: Date = new Date(),
  windowDays = 30,
): RunRate {
  const from = new Date(now.getTime() - windowDays * DAY_MS);
  const spends: Array<{ at: Date; amount: number }> = [];

  /*
   * ── A REFUNDED CHARGE IS NOT A DAY'S SPENDING ────────────────────────────────
   *
   * This loop selected on `cat.flow === "out"` alone, with no status filter, so every declined
   * bill counted at full value towards the rate — and the rate is what the month-end projection
   * shown to the customer is built from.
   *
   * On the real customer this was found on, September carried ₦81,703 of `refunded` debits
   * against ₦34,328.50 of spending that actually stayed out. Their projected month-end balance
   * was therefore built on roughly three times the money they had spent.
   *
   * The direction is the merciful one — an over-stated rate under-states the projection, and
   * cashflow.ts's own docblock says an over-optimistic projection is the dangerous direction. It
   * is still wrong, and wrong in a way the customer cannot see or argue with.
   *
   * `refundsInWindow` handles the other half: a refund whose original debit STAYS settled
   * (`card_issuance_refund` against a `card_issuance_fee`) has to come back off the total, or the
   * fee is counted as spending it never was. Subtracted from the total rather than from a
   * particular day, because a refund lands whenever the provider gets round to it and attributing
   * it to its charge's date would be a guess.
   */
  let refundsInWindow = 0;
  for (const tx of txs) {
    if (!isSettled(tx)) continue;
    const cat = categorise(tx);
    const raw = tx.createdAt;
    const at = raw instanceof Date ? raw : new Date(String(raw ?? ""));
    if (Number.isNaN(at.getTime())) continue;
    if (at < from || at > now) continue;
    const amount = Math.abs(Number(tx.amount) || 0);
    if (amount === 0) continue;

    if (cat.flow === "refund" && cat.offsets) {
      refundsInWindow += amount;
      continue;
    }
    if (cat.flow !== "out") continue;
    spends.push({ at, amount });
  }

  if (!spends.length) {
    return {
      perDay: null,
      everydayPerDay: null,
      daysObserved: 0,
      basis: 0,
      oneOffTotal: 0,
      unavailableReason: "no-spending",
    };
  }

  const earliest = spends.reduce((a, b) => (a.at < b.at ? a : b)).at;
  const daysObserved = Math.max(
    1,
    Math.round((now.getTime() - earliest.getTime()) / DAY_MS),
  );
  /*
   * Never below zero. A window can legitimately hold more refund than charge — a fee levied on
   * the 28th and refunded on the 2nd — and a negative run rate would project a balance that grows
   * because the customer is spending.
   */
  const total = Math.max(0, spends.reduce((s, x) => s + x.amount, 0) - refundsInWindow);

  if (daysObserved < MIN_RUN_RATE_DAYS) {
    return {
      perDay: null,
      everydayPerDay: null,
      daysObserved,
      basis: total,
      oneOffTotal: 0,
      unavailableReason: "insufficient-history",
    };
  }

  const amounts = spends.map((s) => s.amount).sort((a, b) => a - b);
  const mid = Math.floor(amounts.length / 2);
  const medianAmount =
    amounts.length % 2 ? amounts[mid]! : (amounts[mid - 1]! + amounts[mid]!) / 2;
  const outlierAbove = medianAmount * 4;

  const everyday = spends.filter((s) => s.amount < outlierAbove);
  /*
   * Both trimmed figures are capped at the net total, and that is not cosmetic.
   *
   * `total` is now net of offsetting refunds while these two are sums over gross rows, so without
   * the cap a customer whose fees were refunded could see an "ordinary day" larger than everything
   * they spent, and a negative one-off total. Capping keeps the parts inside the whole.
   */
  const everydayTotal = Math.min(total, everyday.reduce((sum, s) => sum + s.amount, 0));
  const oneOffTotal = Math.max(0, total - everydayTotal);

  /*
   * Nothing left once refunds are taken off. Every charge in the window came back, so there is no
   * rate to report and certainly none to project a balance from. `no-spending` is the honest
   * reason: the customer did not, on net, spend anything.
   */
  if (total === 0) {
    return {
      perDay: null,
      everydayPerDay: null,
      daysObserved,
      basis: 0,
      oneOffTotal: 0,
      unavailableReason: "no-spending",
    };
  }

  return {
    perDay: total / daysObserved,
    /*
     * Suppressed when trimming removed most of the spending.
     *
     * With frequent small top-ups the median is tiny, so a threshold of four times it can
     * exclude the majority of what the customer actually spends — at which point the
     * remainder is not "an ordinary day", it is the airtime. Reporting nothing is better
     * than reporting a figure that describes almost none of their money.
     */
    everydayPerDay: everydayTotal / total < 0.35 ? null : everydayTotal / daysObserved,
    daysObserved,
    basis: total,
    oneOffTotal,
  };
}

export interface CashFlowPicture {
  balance: number;
  /** Money in and out over the window the caller measured. */
  moneyIn: number;
  moneyOut: number;
  net: number;
  /** Known standing instructions due inside the horizon. */
  commitments: Commitment[];
  committed: number;
  daysLeftInMonth: number;
  runRate: RunRate;
  /**
   * Balance projected to the end of the calendar month.
   *
   * `null` when the run rate could not be measured. A projection built on a default is
   * indistinguishable from one built on evidence once it is on the screen.
   */
  projectedMonthEnd: number | null;
}

/** Days remaining in the current month, counting today as still to be lived. */
export function daysLeftInMonth(now: Date): number {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Math.max(0, lastDay - now.getUTCDate());
}

export function buildCashFlow(params: {
  balance: unknown;
  transactions: readonly CategorisableTransaction[];
  commitments: readonly Commitment[];
  now?: Date;
}): CashFlowPicture {
  const now = params.now ?? new Date();
  const balance = Number(params.balance) || 0;

  /*
   * ── THE SHARED RULE, NOT A LOCAL COPY OF IT ──────────────────────────────────
   *
   * This was its own loop:
   *
   *     if (cat.flow === "in")  moneyIn  += amount;
   *     else if (cat.flow === "out") moneyOut += amount;
   *
   * which is the arithmetic every other total in this codebase was deliberately migrated OFF.
   * `netMoneyFlow` is documented as "the one function both a route and Fin call", and
   * `buildPeriodTotals` records that its own copy of this loop "had its own copy of the totals
   * arithmetic — including the same refund defect". This loop was the last copy, and it was
   * missed.
   *
   * Two things it got wrong, both proven against a real customer's September:
   *
   *   · NO STATUS FILTER. A declined bill keeps its debit row at full value, flipped to
   *     `refunded`. Feeding 186 real rows through the old loop reported ₦123,031.50 of spending
   *     where the netted rule reports ₦34,328.50 — ₦81,703 of it charges that were refunded and
   *     ₦2,960 that outright failed. It survived only because every caller happened to pre-filter;
   *     one that forgot would have reported nearly four times the customer's real spending.
   *   · NO REFUND OFFSETTING. `card_issuance_refund` cancels a fee whose debit stays `completed`,
   *     so the pair has to net to zero. The old loop ignored `refund` flows entirely and left the
   *     fee standing.
   *
   * Fixing it here rather than at the callers is the point: the defect was that this arithmetic
   * existed twice, so a second correct copy would be the same mistake again.
   */
  const totals = netMoneyFlow(params.transactions);
  const moneyIn = totals.moneyIn;
  const moneyOut = totals.moneyOut;

  const daysLeft = daysLeftInMonth(now);
  const runRate = dailyRunRate(params.transactions, now);

  /*
   * Only commitments falling INSIDE the rest of the month count towards the month-end
   * figure. A payment due on the 4th of next month is a real commitment and is listed, but
   * subtracting it from this month's projection would understate what the customer has.
   */
  const dueThisMonth = params.commitments
    .filter((c) => c.daysAway <= daysLeft)
    .reduce((sum, c) => sum + c.amount, 0);

  const projectedMonthEnd =
    runRate.perDay === null ? null : balance - dueThisMonth - runRate.perDay * daysLeft;

  return {
    balance,
    moneyIn,
    moneyOut,
    net: moneyIn - moneyOut,
    commitments: [...params.commitments],
    committed: committedTotal(params.commitments),
    daysLeftInMonth: daysLeft,
    runRate,
    projectedMonthEnd,
  };
}

/* -------------------------------------------------------------------------- */
/* Affordability                                                              */
/* -------------------------------------------------------------------------- */

export type AffordabilityVerdict =
  | "comfortable"
  | "tight"
  | "not-without-going-short"
  | "insufficient-balance"
  | "unknown";

export interface Affordability {
  amount: number;
  verdict: AffordabilityVerdict;
  balance: number;
  /** Known commitments due before the month ends. */
  committedBeforeMonthEnd: number;
  /** Ordinary spending expected over the rest of the month. `null` if unmeasurable. */
  expectedOrdinarySpend: number | null;
  /** What would be left after the purchase, the commitments and ordinary spending. */
  remainingAfter: number | null;
  /**
   * The customer's own typical weekly spend, as the yardstick for "a small buffer".
   *
   * A fixed naira floor cannot work here: ₦20,000 left over is a fortnight of slack for
   * one customer and two days for another. Judging the leftover against what THEY spend
   * is the only comparison that means anything.
   */
  weeklyYardstick: number | null;
}

/**
 * Whether a purchase leaves the customer somewhere sensible.
 *
 * Deliberately not a yes/no. The verdict names a situation and every number behind it is
 * returned, so Fin can explain the reasoning and the customer can overrule it — they know
 * things about their month that the ledger does not.
 */
export function assessAffordability(params: {
  amount: number;
  cashFlow: CashFlowPicture;
}): Affordability {
  const { amount, cashFlow } = params;
  const { balance, daysLeftInMonth: daysLeft, runRate } = cashFlow;

  const committedBeforeMonthEnd = cashFlow.commitments
    .filter((c) => c.daysAway <= daysLeft)
    .reduce((sum, c) => sum + c.amount, 0);

  // Checked first and independently of everything else: if the money is not there, no
  // amount of reasoning about run rates changes the answer.
  if (amount > balance) {
    return {
      amount,
      verdict: "insufficient-balance",
      balance,
      committedBeforeMonthEnd,
      expectedOrdinarySpend: runRate.perDay === null ? null : runRate.perDay * daysLeft,
      remainingAfter: null,
      weeklyYardstick: runRate.perDay === null ? null : runRate.perDay * 7,
    };
  }

  if (runRate.perDay === null) {
    /*
     * The balance covers it, but there is not enough history to say what the rest of the
     * month costs. `unknown` rather than `comfortable`: the honest answer is that the money
     * is there and the consequences cannot be assessed yet.
     */
    return {
      amount,
      verdict: "unknown",
      balance,
      committedBeforeMonthEnd,
      expectedOrdinarySpend: null,
      remainingAfter: balance - amount - committedBeforeMonthEnd,
      weeklyYardstick: null,
    };
  }

  const expectedOrdinarySpend = runRate.perDay * daysLeft;
  const remainingAfter = balance - amount - committedBeforeMonthEnd - expectedOrdinarySpend;
  const weeklyYardstick = runRate.perDay * 7;

  let verdict: AffordabilityVerdict;
  if (remainingAfter < 0) verdict = "not-without-going-short";
  else if (remainingAfter < weeklyYardstick) verdict = "tight";
  else verdict = "comfortable";

  return {
    amount,
    verdict,
    balance,
    committedBeforeMonthEnd,
    expectedOrdinarySpend,
    remainingAfter,
    weeklyYardstick,
  };
}

/* -------------------------------------------------------------------------- */
/* Savings goals                                                              */
/* -------------------------------------------------------------------------- */

export interface SavingsPlan {
  target: number;
  alreadySaved: number;
  remaining: number
  months: number;
  perMonth: number;
  perWeek: number;
  perDay: number;
  /**
   * Whether the plan fits inside what the customer currently keeps.
   *
   * `null` when there is not enough history to compare against — the arithmetic of the
   * plan is still correct and still worth giving, but whether it is achievable is a
   * separate claim that needs evidence.
   */
  fitsCurrentSurplus: boolean | null;
  /** Average monthly surplus, measured. `null` when unmeasurable. */
  monthlySurplus: number | null;
  /** The monthly shortfall against that surplus, when there is one. */
  shortfallPerMonth: number | null;
}

/**
 * What a savings target costs per month, week and day.
 *
 * Pure arithmetic, and deliberately separable from any judgement about whether the
 * customer can manage it: the numbers are always right, and the achievability question is
 * answered only when there is a measured surplus to answer it with.
 */
export function planSavings(params: {
  target: number;
  months: number;
  alreadySaved?: number;
  /** Measured monthly surplus (income minus spending). Omit when unknown. */
  monthlySurplus?: number | null;
}): SavingsPlan {
  const target = Math.max(0, params.target);
  const alreadySaved = Math.max(0, params.alreadySaved ?? 0);
  const months = Math.max(1, params.months);
  const remaining = Math.max(0, target - alreadySaved);

  const perMonth = remaining / months;
  const surplus = params.monthlySurplus ?? null;

  return {
    target,
    alreadySaved,
    remaining,
    months,
    perMonth,
    perWeek: (perMonth * 12) / 52,
    perDay: (perMonth * 12) / 365,
    fitsCurrentSurplus: surplus === null ? null : surplus >= perMonth,
    monthlySurplus: surplus,
    shortfallPerMonth: surplus === null ? null : Math.max(0, perMonth - surplus),
  };
}
