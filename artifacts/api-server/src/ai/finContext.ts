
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

/*
 * Classification now lives in `fin/categorise.ts`.
 *
 * It used to be two Sets and an `isCredit` declared here, byte-identical to three more
 * copies in routes.ts. They agreed; nothing made them keep agreeing. More importantly the
 * categoriser knows something these Sets did not: what a category is CALLED. Grouping by
 * the raw `transactions.type` is what put `utility_convenience_fee` in front of a customer
 * as though it were a word.
 */
import {
  categorise,
  humaniseType,
  moneyDirection,
  netMoneyFlow,
  spendByCategory,
  spendByMerchant,
  extractMerchant,
} from "../fin/categorise.js";
import { detectRecurring, type Commitment } from "../fin/recurring.js";
import { categorySpikes } from "../fin/alertRules.js";
import { assessAffordability, buildCashFlow, MIN_RUN_RATE_DAYS } from "../fin/cashflow.js";
import { buildHealthIndicator, weakestDimension } from "../fin/health.js";
import type { BudgetProgress } from "../fin/budgets.js";
import type { GoalProgress } from "../fin/goals.js";
import { statedMonthlyIncome, type MemoryEntry } from "../fin/memoryKinds.js";

/**
 * Which way the money went, for the sign Fin prints.
 *
 * Was `isCredit`, i.e. `flow === "in"`, which put refunds on the wrong side: a refund is not
 * income, but it is certainly not money leaving, and the list showed it as a debit.
 */
function direction(tx: TransactionLike): "in" | "out" {
  return moneyDirection(tx);
}

function isInternalMovement(tx: TransactionLike): boolean {
  return categorise(tx).flow === "internal";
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

/**
 * The closing balance of each recent CLOSED day, newest first.
 *
 * Derived from the per-transaction `available_balance_after` snapshots — the same mechanism
 * `statements.ts` uses to reconstruct an opening and closing balance for a statement period, so
 * this is not a new source of truth, only an existing one Fin was never handed.
 *
 * Rows must arrive newest-first, which makes the first snapshot seen for a date the LAST one of
 * that day. Unsettled rows are deliberately included: a pending debit has already moved the
 * available balance, and the question being answered — "what did I have yesterday" — is about
 * what the customer could see, not about what eventually settled.
 *
 * Today is excluded: a closing balance for a day still running is not one, and the live balance
 * is already in the context.
 */
export function dailyClosingBalances(
  rows: ReadonlyArray<{ createdAt?: Date | string | null; availableBalanceAfter?: unknown }>,
  now: Date,
  maxDays = 14,
): Array<{ date: string; closing: number }> {
  const today = lagosDateString(now);
  const seen = new Map<string, number>();

  for (const row of rows) {
    if (row.availableBalanceAfter === null || row.availableBalanceAfter === undefined) continue;
    const at = row.createdAt instanceof Date ? row.createdAt : new Date(String(row.createdAt ?? ""));
    if (Number.isNaN(at.getTime())) continue;

    const date = lagosDateString(at);
    if (date === today) continue;
    if (seen.has(date)) continue;

    const closing = Number(row.availableBalanceAfter);
    if (!Number.isFinite(closing)) continue;
    seen.set(date, Math.round(closing * 100) / 100);
  }

  return [...seen.entries()]
    .sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .slice(0, maxDays)
    .map(([date, closing]) => ({ date, closing }));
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
  /**
   * Standing instructions PulsePay will collect, when the caller looked them up.
   *
   * OMIT rather than pass an empty array when the lookup did not happen or failed. An empty
   * array is rendered as "none due in the next 45 days", which is a claim; an absent key
   * renders nothing at all. Those are different things to tell somebody about their money,
   * and this is the seam where the difference is decided.
   */
  commitments?: Commitment[];
  /** Total currently held in open vaults. Only used when `commitments` was supplied. */
  vaultBalance?: number;
  /** Budgets with this month's progress already computed. Omit when not looked up. */
  budgets?: BudgetProgress[];
  /** Goals with progress already computed. Omit when not looked up. */
  goals?: GoalProgress[];
  /** What the customer has told Fin. Omit when not looked up. */
  memory?: MemoryEntry[];
  /**
   * An amount the customer is weighing up, when this turn's message named one.
   *
   * Supplied by the caller because deciding it requires the message, and this function is
   * deliberately about the ledger rather than the conversation. `spendAmountInQuestion` in
   * fin/actions.ts is what produces it.
   *
   * Null or absent on most turns. Only used when `commitments` was also supplied, since the
   * assessment is built on the cash-flow picture.
   */
  affordabilityAmount?: number | null;
  /**
   * Transactions found by searching narrations, when this turn's message asked for one.
   *
   * Passed as RAW rows rather than pre-shaped matches, on purpose: routing them through this
   * function is what applies `safeNote` and `sanitiseCounterparty` to them. This module is the
   * single gate deciding what leaves PulsePay, and a caller that shaped its own rows would be a
   * second path around it.
   *
   * `rows: []` is a real answer — searched, nothing found — and is rendered differently from an
   * absent key. See the note on `noteSearch` in prompts/fin.ts.
   *
   * These rows deliberately include unsettled statuses and are never added to any total.
   */
  noteSearch?: { term: string; rows: TransactionLike[]; truncated: boolean };
  /**
   * Closing balances for recent days, newest first, from `dailyClosingBalances`.
   *
   * Passed in rather than derived from `transactions`, because the rows this needs are not the
   * rows the totals need: it wants unsettled movements too (a pending debit has already changed
   * what the customer can see) and only two columns of them. Omitted entirely when the read
   * fails, which renders as no block at all rather than as an empty one.
   */
  dailyBalances?: Array<{ date: string; closing: number }>;
}): FinancialContext {
  const currency = params.currency ?? "NGN";
  const balance = Number(params.balance) || 0;
  const now = params.now ?? new Date();

  /*
   * ── The figure Fin quotes, and why it used to be too big ─────────────────────
   *
   * This was a loop reading `if (isCredit(tx)) income else expenses`. A refund's flow is
   * neither — it is `refund` — so every refund credit fell into the `else` and was added to
   * EXPENSES. On a day of failed purchases that were all refunded, that counted the money
   * twice: once as the charge and once as the money coming back.
   *
   * The customer asked "how much left my account today", was told ₦27,621.00, and the header
   * of the very same screen said ₦13,866.00. Both came from these same rows. `/api/money/summary`
   * behind that header had the netting right; this had it wrong, so the customer was left
   * choosing which of PulsePay's two answers about their own money to believe.
   *
   * `netMoneyFlow` is now the single definition, shared with that endpoint. See its docblock
   * for what each rule is for.
   */
  const totals = netMoneyFlow(params.transactions);
  const totalIncome = totals.moneyIn;
  const totalExpenses = totals.moneyOut;

  let largest: FinancialContext["largestTransaction"];

  for (const tx of params.transactions) {
    const amount = Math.abs(Number(tx.amount) || 0);
    if (amount === 0) continue;
    if (isInternalMovement(tx)) continue;

    if (!largest || amount > largest.amount) {
      largest = {
        amount,
        type: tx.type || "unknown",
        label: humaniseType(tx.type),
        description: safeNote(tx),
        counterparty: sanitiseCounterparty(tx.counterparty) || extractMerchant(tx) || "",
        direction: direction(tx),
      };
    }
  }

  /*
   * The category rows come from the same netting as the total above, so the breakdown adds up
   * to the headline. Previously the total included refunds and `spendByCategory` excluded them,
   * so a customer who added the rows up got a different answer from the one printed above them
   * — and asking Fin to explain the difference produced an invention.
   */
  const spendingByCategory = totals.categories.map((row) => ({
    category: row.key,
    label: row.label,
    total: row.total,
    count: row.count,
  }));

  /*
   * Who the money actually went to.
   *
   * The reported complaint was that Fin should know "what customers pay airtime, the person
   * they transferred money to, whatever they did with their money". The category answers
   * "airtime"; this answers "MTN", and for a transfer it answers with the person's name.
   * Nothing here is guessed — see the PARSE, NEVER GUESS rule in fin/categorise.ts — so a
   * merchant Fin cannot identify is simply absent from the list rather than bucketed as
   * "Unknown".
   */
  const spendingByMerchant = spendByMerchant(params.transactions)
    .slice(0, 10)
    .map((row) => ({ name: row.label, total: row.total, count: row.count }));

  const recentTransactions = params.transactions
    .slice(0, params.recentLimit ?? 20)
    .map((tx) => ({
      type: tx.type || "unknown",
      // The sayable name. `type` is kept alongside it because the prompt's rules about
      // pending statuses and internal movements are written against the raw values.
      label: humaniseType(tx.type),
      amount: Math.abs(Number(tx.amount) || 0),
      direction: direction(tx),
      note: safeNote(tx),
      status: String(tx.status ?? "unknown"),
      date: formatDate(tx.createdAt),
      // Empty string rather than omitted, so the model sees a consistent shape and does
      // not have to reason about a missing key meaning something different from a blank.
      // Falls back to the biller parsed out of the note, so an airtime row can say MTN.
      counterparty: sanitiseCounterparty(tx.counterparty) || extractMerchant(tx) || "",
    }));

  const periods = buildPeriodTotals(params.transactions, now);
  const planning = buildPlanning({
    balance: params.balance,
    transactions: params.transactions,
    periods,
    commitments: params.commitments,
    vaultBalance: params.vaultBalance,
    memory: params.memory,
    affordabilityAmount: params.affordabilityAmount,
    now,
  });

  /*
   * Narration search results, shaped here so the note and counterparty gates apply to them.
   *
   * Deliberately NOT part of `buildPlanning`, which returns `{}` unless the caller looked up
   * commitments. A customer looking for a payment must get their search answered even when the
   * planning reads failed — those are unrelated concerns, and coupling them would make the
   * feature vanish during exactly the kind of partial outage that makes people check their
   * money.
   *
   * `rows: []` produces `matches: []`, which the prompt renders as "searched, found nothing" —
   * a different and better answer than the block being absent.
   */
  const noteSearch: Partial<FinancialContext> = params.noteSearch
    ? {
        noteSearch: {
          term: params.noteSearch.term,
          truncated: params.noteSearch.truncated,
          matches: params.noteSearch.rows.map((tx) => ({
            amount: Math.abs(Number(tx.amount) || 0),
            direction: direction(tx),
            label: humaniseType(tx.type),
            /*
             * The status as recorded, lowercased for consistency with `recentTransactions`.
             * Never normalised into a friendlier word: the prompt requires Fin to repeat it,
             * and "failed" must not become "unsuccessful" on the way out.
             */
            status: String(tx.status ?? "unknown").trim().toLowerCase() || "unknown",
            date: formatDate(tx.createdAt),
            note: safeNote(tx),
            counterparty: sanitiseCounterparty(tx.counterparty) || extractMerchant(tx) || "",
          })),
        },
      }
    : {};

  /*
   * Budgets, goals and memory are mapped straight through rather than computed here: their
   * progress needs database reads (this month's spend against a limit, a vault balance), and
   * this function is deliberately pure so it can be tested without one. The caller does the
   * reading; this decides what shape reaches the model.
   */
  const planningExtras: Partial<FinancialContext> = {};

  if (params.budgets) {
    planningExtras.budgets = params.budgets.map((b) => ({
      label: b.label,
      limit: b.limit,
      spent: b.spent,
      remaining: b.remaining,
      share: b.share,
      state: b.state,
      daysLeftInMonth: b.daysLeftInMonth,
    }));
  }

  if (params.goals) {
    planningExtras.goals = params.goals.map((g) => ({
      name: g.name,
      target: g.target,
      targetDate: g.targetDate,
      saved: g.saved,
      monthsRemaining: g.monthsRemaining,
      perMonth: g.plan ? g.plan.perMonth : null,
      achievable: g.plan ? g.plan.fitsCurrentSurplus : null,
      shortfallPerMonth: g.plan ? g.plan.shortfallPerMonth : null,
      linkBroken: g.linkBroken,
      achieved: g.achievedAt !== null,
    }));
  }

  if (params.memory) {
    planningExtras.memory = params.memory.map((m) => ({
      label: m.label,
      /*
       * Amounts are formatted here rather than left as numbers, because this block is prose
       * in the prompt and `800000` invites the model to reproduce it as "800000" — which
       * breaks the money-precision rule that every amount is written in full with separators.
       */
      value:
        typeof m.value === "number"
          ? formatNaira(m.value)
          : String(m.value),
    }));
  }

  return {
    currency,
    balance,
    periodLabel: params.periodLabel,
    transactionCount: params.transactions.length,
    totalIncome,
    totalExpenses,
    spendingByCategory,
    spendingByMerchant,
    largestTransaction: largest,
    recentTransactions,
    ...(params.dailyBalances?.length ? { dailyBalances: params.dailyBalances } : {}),
    asOf: {
      iso: now.toISOString(),
      date: lagosDateString(now),
      human: lagosHumanTimestamp(now),
    },
    periods,
    ...planning,
    ...planningExtras,
    ...noteSearch,
  };
}

/** Naira with separators and two decimals, matching the money-precision rule. */
function formatNaira(amount: number): string {
  return `₦${amount.toLocaleString("en-NG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * The planning blocks, or nothing.
 *
 * Split out because it is the part with a precondition: everything above can be computed
 * from a balance and a list of transactions, while these need the caller to have looked up
 * the customer's standing instructions. Returning `{}` when it did not is what keeps the
 * absent-versus-empty distinction honest all the way to the prompt.
 */
function buildPlanning(params: {
  balance: unknown;
  transactions: TransactionLike[];
  periods: PeriodTotals[];
  commitments?: Commitment[];
  vaultBalance?: number;
  memory?: MemoryEntry[];
  /** An amount the customer is weighing up, when they named one. */
  affordabilityAmount?: number | null;
  now: Date;
  /* Narration search is NOT here — see the note at its assembly in buildFinancialContext. */
}): Partial<FinancialContext> {
  if (!params.commitments) return {};
  const { commitments, now } = params;

  const cashFlow = buildCashFlow({
    balance: params.balance,
    transactions: params.transactions,
    commitments,
    now,
  });

  /*
   * Which categories have jumped since last month.
   *
   * Built from the raw transactions rather than from `params.periods`, because the per-period
   * `categories` list is capped at the top five — a spike in a sixth category would be invisible.
   * The windows come from `namedPeriods` and the grouping from `spendByCategory`, which is
   * exactly how `fin/watch.ts` builds the same two maps for the alert path.
   */
  const monthWindows = namedPeriods(now);
  const inWindow = (from: Date, to: Date) =>
    params.transactions.filter((tx) => {
      const at = tx.createdAt instanceof Date ? tx.createdAt : new Date(String(tx.createdAt ?? ""));
      return !Number.isNaN(at.getTime()) && at >= from && at < to;
    });
  const unusualSpending = categorySpikes(
    new Map(
      spendByCategory(inWindow(monthWindows.thisMonth.from, monthWindows.thisMonth.to)).map((r) => [
        r.key,
        r.total,
      ]),
    ),
    new Map(
      spendByCategory(inWindow(monthWindows.lastMonth.from, monthWindows.lastMonth.to)).map((r) => [
        r.key,
        r.total,
      ]),
    ),
  )
    // Three at most, matching the list cap in the voice standard. The function sorts by size of
    // increase, so these are the ones that matter.
    .slice(0, 3)
    .map((u) => ({
      label: u.label,
      thisMonth: u.thisMonth,
      lastMonth: u.lastMonth,
      percent: u.percent,
    }));

  const recurring = detectRecurring(params.transactions, now).map((r) => ({
    payee: r.payee,
    categoryLabel: r.categoryLabel,
    typicalAmount: r.typicalAmount,
    occurrences: r.occurrences,
    cadence: r.cadence,
    averageIntervalDays: r.averageIntervalDays,
    expectedNext: r.expectedNext,
  }));

  /*
   * The health indicator is measured against COMPLETE months only.
   *
   * "Last month" is finished; "this month" is however many days have elapsed. Feeding a
   * part-month into an income-versus-spending ratio produces a figure that improves every
   * time somebody checks it early in the month and collapses at the end — the same class of
   * error the `complete` flag on each period exists to prevent.
   */
  const lastMonth = params.periods.find((p) => p.complete && p.label.startsWith("last month"));
  const completeMonths = params.periods.filter((p) => p.complete && p.label.startsWith("last month"));

  /*
   * Income the customer stated takes precedence over wallet inflow.
   *
   * PulsePay only sees what arrived in THIS wallet. For a great many customers that is a
   * fraction of what they earn — salary paid to another bank, cash income, a second account.
   * Scoring "spending against income" on wallet inflow alone reports somebody who funds this
   * wallet with ₦50,000 a month and spends ₦45,000 as being on the edge, when they earn far
   * more and this is their spending wallet.
   *
   * It is unverified, and the prompt says so wherever a figure derived from it is used. But
   * the customer knows their own income and we do not, so treating our partial view as more
   * authoritative than their statement is the wrong default.
   */
  const stated = params.memory ? statedMonthlyIncome(params.memory) : null;
  const monthlyIncome = stated ?? lastMonth?.income ?? 0;

  const health = buildHealthIndicator({
    cashFlow,
    monthlyIncome,
    monthlySpend: lastMonth?.expenses ?? 0,
    monthlySpendHistory: completeMonths.map((p) => p.expenses),
    recurring: [],
    vaultBalance: params.vaultBalance ?? 0,
  });

  return {
    commitments: commitments.map((c) => ({ ...c })),
    recurring,
    unusualSpending,
    cashFlow: {
      committed: cashFlow.committed,
      daysLeftInMonth: cashFlow.daysLeftInMonth,
      dailyRunRate: cashFlow.runRate.perDay,
      everydayRunRate: cashFlow.runRate.everydayPerDay,
      runRateUnavailableReason:
        cashFlow.runRate.unavailableReason === "insufficient-history"
          ? `only ${cashFlow.runRate.daysObserved} days of spending history, ${MIN_RUN_RATE_DAYS} needed`
          : cashFlow.runRate.unavailableReason === "no-spending"
            ? "no spending recorded in the period"
            : undefined,
      projectedMonthEnd: cashFlow.projectedMonthEnd,
    },
    /*
     * The affordability assessment, only when there is an amount to assess.
     *
     * Computed HERE, from the same `cashFlow` the rest of this block is built on, for the
     * reason the module docblock gives about period totals: a model handed a balance and a
     * run rate does this arithmetic badly, and the customer cannot tell that it did. The
     * function has existed and been tested since the cash-flow layer was written — it simply
     * had no caller, so "Can I afford ₦100,000?" (a suggested prompt on both clients) was
     * being answered by the model unaided.
     *
     * Conditional spread rather than an explicit `undefined`, so the key is genuinely absent
     * when no amount was named. `formatFinancialContext` keys the whole prompt section off
     * `ctx.affordability` being present, and an absent assessment must not read as a verdict.
     */
    ...(params.affordabilityAmount
      ? {
          affordability: (() => {
            const a = assessAffordability({
              amount: params.affordabilityAmount,
              cashFlow,
            });
            return {
              amount: a.amount,
              verdict: a.verdict,
              balance: a.balance,
              committedBeforeMonthEnd: a.committedBeforeMonthEnd,
              expectedOrdinarySpend: a.expectedOrdinarySpend,
              remainingAfter: a.remainingAfter,
              weeklyYardstick: a.weeklyYardstick,
            };
          })(),
        }
      : {}),
    health: {
      overall: health.overall,
      band: health.band,
      dimensions: health.dimensions.map((d) => ({
        label: d.label,
        score: d.score,
        explanation: d.explanation,
      })),
      notMeasured: health.notMeasured.map((n) => ({ label: n.label, reason: n.reason })),
      disclosure: health.disclosure,
      /*
       * The weakest dimension, picked here rather than by the model.
       *
       * `weakestDimension` was written alongside the indicator and never called. Its purpose is
       * stated in its own docblock — "what Fin should talk about instead of the total" — and the
       * prompt was separately instructing the model to find it by eye.
       */
      weakest: (() => {
        const w = weakestDimension(health);
        return w ? { label: w.label, score: w.score, explanation: w.explanation } : null;
      })(),
    },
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
    const inWindow: TransactionLike[] = [];

    for (const tx of transactions) {
      const at = tx.createdAt instanceof Date ? tx.createdAt : new Date(String(tx.createdAt ?? ""));
      if (Number.isNaN(at.getTime())) continue;
      if (at < window.from || at >= window.to) continue;
      inWindow.push(tx);
    }

    /*
     * Netted by the same shared rule as the headline and as `/api/money/summary`.
     *
     * This loop had its own copy of the totals arithmetic — including the same refund defect —
     * so "how much left my account today" was overstated by every refund of the day. These are
     * the figures the prompt tells Fin to read directly and never re-derive, which is exactly
     * why they have to be right: there is nothing downstream to catch them.
     */
    const totals = netMoneyFlow(inWindow);

    return {
      label: window.label,
      from: lagosDateString(window.from),
      to: lagosDateString(new Date(window.to.getTime() - 1)),
      income: totals.moneyIn,
      expenses: totals.moneyOut,
      // Internal movements and unsettled rows are not events the customer "did" with money
      // that left, so the count follows the totals rather than the window.
      transactionCount: totals.counted,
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
      categories: totals.categories
        .map((row) => ({ category: row.key, label: row.label, total: row.total }))
        // Five, matching the list cap in the voice standard: a breakdown is a
        // summary, and handing over twenty categories invites a transcript.
        .slice(0, 5),
      /*
       * Who, inside this period.
       *
       * "How much did I send Chidi last month" and "what did I pay MTN this week" are
       * ordinary questions that were previously unanswerable at all: the merchant totals
       * existed only for the whole window, so a per-period version had to be derived from
       * the transaction list — the exact arithmetic that produced a wrong figure and a
       * visible self-correction the last time Fin was asked to do it.
       */
      merchants: spendByMerchant(inWindow)
        .map((row) => ({ name: row.label, total: row.total }))
        .slice(0, 5),
    };
  });
}
