import { and, eq } from "drizzle-orm";
import { subscriptions, vaultAutoFundSchedules, vaultSavings } from "@workspace/db";
import { currentLagosMonth, lagosMonthWindow, lagosYmd, shiftMonth } from "@workspace/statement-period";

import { db } from "../db.js";
import { budgetProgress, listBudgets } from "../fin/budgets.js";
import { netMoneyFlow } from "../fin/categorise.js";
import { goalProgress, listGoals, vaultBalancesFor } from "../fin/goals.js";
import { upcomingCommitments } from "../fin/recurring.js";
import { AUTOFUND_ACTIVE } from "../vault/autoFundPolicy.js";
import { inRange, matchesCustomCategory, type CustomCategory, type LedgerRow } from "./analytics.js";
import { billCategoryLabel, billState, dueDatesUntil, type Bill } from "./bills.js";
import { buildInsights, type BudgetStatus, type Insight } from "./insights.js";
import { autoFundRuns, computeSafeToSpend, type Obligation, type SafeToSpend } from "./safeToSpend.js";
import { detectSalaryCandidates, planSplits, upcomingPayday, type SalaryCandidate, type SplitPlan } from "./salary.js";
import { INCOME_TYPES, setAsideThisCycle } from "./salaryRun.js";
import {
  getSalaryPlan,
  listBills,
  listCategories,
  loadLedgerRows,
  recentSalaryEvents,
  walletFor,
  type SalaryEventView,
  type StoredSalaryPlan,
} from "./store.js";

/** Everything the Money Manager home screen shows, read for one customer at one moment. */
export interface Overview {
  asOf: string;
  balance: number;
  safeToSpend: SafeToSpend;
  month: {
    label: string;
    moneyIn: number;
    moneyOut: number;
    lastMonthLabel: string;
    lastMonthOut: number;
    topCategories: Array<{ key: string; label: string; total: number }>;
    /** This month and the two before it, each category's total, plus the three-month sum. */
    categoryHistory: {
      months: string[];
      rows: Array<{ key: string; label: string; byMonth: number[]; total: number }>;
    };
  };
  salary: {
    plan: StoredSalaryPlan | null;
    nextPayday: string | null;
    preview: SplitPlan | null;
    events: SalaryEventView[];
    candidates: SalaryCandidate[];
  };
  budgets: BudgetStatus[];
  customCategories: Array<CustomCategory & { spent: number }>;
  bills: Array<Bill & { state: string; categoryLabel: string }>;
  goals: Array<{ id: number; name: string; target: number; saved: number | null; share: number | null; targetDate: string | null }>;
  vaults: Array<{ id: number; name: string; saved: number; target: number; locked: boolean }>;
  insights: Insight[];
}

const HISTORY_MONTHS = 6;

export async function buildOverview(userId: string, now: Date = new Date()): Promise<Overview | null> {
  const wallet = await walletFor(userId);
  if (!wallet) return null;

  const current = currentLagosMonth(now);
  const month = lagosMonthWindow(current.year, current.month);
  const last = shiftMonth(current, -1);
  const lastMonth = lagosMonthWindow(last.year, last.month);
  const historyStart = shiftMonth(current, -(HISTORY_MONTHS - 1));
  const rows = await loadLedgerRows(wallet.id, lagosMonthWindow(historyStart.year, historyStart.month).from);
  const today = lagosYmd(now);

  const categories = await listCategories(userId);
  const budgets = await listBudgets(userId);
  const plan = await getSalaryPlan(userId);
  const bills = await listBills(userId);
  const goals = await listGoals(userId);
  const events = await recentSalaryEvents(userId);

  const thisMonthRows = inRange(rows, month.from, month.until);
  const customCategories = categories.map((c) => ({
    ...c,
    spent: Math.round(thisMonthRows.filter((tx) => matchesCustomCategory(tx, c)).reduce((s, tx) => s + Math.abs(Number(tx.amount) || 0), 0) * 100) / 100,
  }));
  const budgetStatuses: BudgetStatus[] = [
    ...budgetProgress(budgets, rows, now).map((b) => ({ key: b.category, label: b.label, limit: b.limit, spent: b.spent, state: b.state })),
    ...customCategories
      .filter((c) => c.monthlyLimit)
      .map((c) => {
        const limit = c.monthlyLimit!;
        const state: BudgetStatus["state"] = c.spent > limit ? "over" : c.spent >= limit * 0.8 ? "approaching" : "under";
        return { key: `custom:${c.id}`, label: c.name, limit, spent: c.spent, state };
      }),
  ];

  const vaultRows = await db
    .select()
    .from(vaultSavings)
    .where(and(eq(vaultSavings.userId, userId), eq(vaultSavings.isBroken, false)));
  const vaults = vaultRows.map((v) => ({
    id: v.id,
    name: v.name,
    saved: Number(v.savedAmount) || 0,
    target: Number(v.targetAmount) || 0,
    locked: Boolean(v.isLocked),
  }));

  const lastSalaryAt = events[0] ? new Date(events[0].receivedAt) : null;
  const payday = plan ? lagosYmd(upcomingPayday(plan.expectedDay, now, lastSalaryAt)) : null;
  const obligations = await collectObligations({ userId, walletId: wallet.id, bills, today, until: payday, now });
  const safeToSpend = computeSafeToSpend({
    balance: wallet.balance,
    today,
    nextPayday: payday,
    obligations,
    setAside: plan ? await setAsideThisCycle(userId, now) : 0,
  });

  const vaultBalances = await vaultBalancesFor(userId);
  const goalRows = goalProgress({ goals, vaultBalances, now }).map((g) => ({
    id: g.id,
    name: g.name,
    target: g.target,
    saved: g.saved,
    share: g.share,
    targetDate: g.targetDate,
  }));

  const thisMonth = netMoneyFlow(thisMonthRows);
  const previous = netMoneyFlow(inRange(rows, lastMonth.from, lastMonth.until));
  const historyMonths = [shiftMonth(current, -2), shiftMonth(current, -1), current].map((k) => lagosMonthWindow(k.year, k.month));
  const perMonth = historyMonths.map((w) => new Map(netMoneyFlow(inRange(rows, w.from, w.until)).categories.map((c) => [c.key, c])));
  const categoryKeys = new Map<string, string>();
  for (const m of perMonth) for (const [k, c] of m) categoryKeys.set(k, c.label);
  const categoryHistory = {
    months: historyMonths.map((w) => w.label),
    rows: [...categoryKeys]
      .map(([key, label]) => {
        const byMonth = perMonth.map((m) => m.get(key)?.total ?? 0);
        return { key, label, byMonth, total: Math.round(byMonth.reduce((a, b) => a + b, 0) * 100) / 100 };
      })
      .sort((a, b) => b.total - a.total),
  };

  const incomeRows = rows.filter((r) => (INCOME_TYPES as readonly string[]).includes(String(r.type)));
  const hasAutomaticSaving = Boolean(plan?.autoAllocate) || obligations.some((o) => o.kind === "savings");

  return {
    asOf: now.toISOString(),
    balance: wallet.balance,
    safeToSpend,
    month: {
      label: month.label,
      moneyIn: thisMonth.moneyIn,
      moneyOut: thisMonth.moneyOut,
      lastMonthLabel: lastMonth.label,
      lastMonthOut: previous.moneyOut,
      topCategories: thisMonth.categories.slice(0, 4).map((c) => ({ key: c.key, label: c.label, total: c.total })),
      categoryHistory,
    },
    salary: {
      plan,
      nextPayday: payday,
      preview: plan ? planSplits(plan.expectedAmount, plan.rules) : null,
      events,
      candidates: plan
        ? []
        : detectSalaryCandidates(
            incomeRows.map((r) => ({
              transactionId: r.id,
              amount: Math.abs(Number(r.amount) || 0),
              receivedAt: r.createdAt instanceof Date ? r.createdAt : new Date(String(r.createdAt)),
              payerName: r.payee ?? null,
            })),
          ),
    },
    budgets: budgetStatuses,
    customCategories,
    bills: bills.map((b) => ({ ...b, state: billState(b, today), categoryLabel: billCategoryLabel(b.category) })),
    goals: goalRows,
    vaults,
    insights: buildInsights({ rows, budgets: budgetStatuses, hasAutomaticSaving, now }),
  };
}

/** Bills, subscriptions and automatic savings falling due before the next payday (or in 30 days). */
async function collectObligations(p: {
  userId: string;
  walletId: number;
  bills: readonly Bill[];
  today: string;
  until: string | null;
  now: Date;
}): Promise<Obligation[]> {
  const horizon = p.until && p.until > p.today ? p.until : new Date(Date.parse(`${p.today}T00:00:00Z`) + 30 * 86_400_000).toISOString().slice(0, 10);
  const out: Obligation[] = [];

  for (const bill of p.bills.filter((b) => b.isActive)) {
    for (const due of dueDatesUntil(bill, horizon)) {
      out.push({ label: bill.name, amount: bill.amount, dueDate: due < p.today ? p.today : due, kind: "bill" });
    }
  }

  const subs = await db
    .select({
      name: subscriptions.name,
      amount: subscriptions.amount,
      frequency: subscriptions.frequency,
      nextPaymentDate: subscriptions.nextPaymentDate,
      isActive: subscriptions.isActive,
      status: subscriptions.status,
    })
    .from(subscriptions)
    .where(eq(subscriptions.walletId, p.walletId));
  for (const c of upcomingCommitments(subs, p.now, 62)) {
    out.push({ label: c.name, amount: c.amount, dueDate: c.dueOn, kind: "subscription" });
  }

  const schedules = await db
    .select({
      amountKobo: vaultAutoFundSchedules.amountKobo,
      frequency: vaultAutoFundSchedules.frequency,
      nextRunAt: vaultAutoFundSchedules.nextRunAt,
      vaultId: vaultAutoFundSchedules.vaultId,
    })
    .from(vaultAutoFundSchedules)
    .where(and(eq(vaultAutoFundSchedules.userId, p.userId), eq(vaultAutoFundSchedules.status, AUTOFUND_ACTIVE)));
  for (const s of schedules) {
    const runs = autoFundRuns({ nextRunAt: s.nextRunAt, frequency: s.frequency as "daily" | "weekly" | "monthly" }, p.today, horizon);
    for (const due of runs) out.push({ label: "Automatic saving", amount: s.amountKobo / 100, dueDate: due, kind: "savings" });
  }

  return out;
}
