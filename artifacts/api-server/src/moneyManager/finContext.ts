import type { Overview } from "./overview.js";

/**
 * What Fin is told about Money Manager. A narrowed copy of the overview: figures and names only,
 * no ids beyond what an action needs, nothing from other customers.
 */
export interface MoneyManagerContext {
  safeToSpend: {
    amount: number;
    perDay: number;
    daysLeft: number;
    windowEnds: string;
    endsAtPayday: boolean;
    reserved: { bills: number; subscriptions: number; savings: number; setAside: number; total: number };
    shortfall: number;
  };
  salary: {
    hasPlan: boolean;
    employerName: string | null;
    expectedAmount: number | null;
    expectedDay: number | null;
    automatic: boolean;
    nextPayday: string | null;
    splits: Array<{ label: string; destination: string; amount: number }>;
    leftToSpend: number | null;
    /** The most recent salary and what was actually done with it (not the plan's estimate). */
    lastSalary: {
      amount: number;
      receivedAt: string;
      status: string;
      splits: Array<{ label: string; destination: string; amount: number; status: string }>;
      leftToSpend: number;
    } | null;
    suggestion: { payerName: string; typicalAmount: number; typicalDay: number } | null;
  };
  bills: Array<{ name: string; amount: number; dueDate: string; state: string; frequency: string }>;
  customBudgets: Array<{ name: string; limit: number | null; spent: number }>;
  insights: Array<{ title: string; body: string }>;
  categoryHistory: { months: string[]; rows: Array<{ label: string; byMonth: number[]; total: number }> };
}

export function toFinContext(o: Overview): MoneyManagerContext {
  const plan = o.salary.plan;
  const last = o.salary.events[0];
  return {
    safeToSpend: {
      amount: o.safeToSpend.safeToSpend,
      perDay: o.safeToSpend.perDay,
      daysLeft: o.safeToSpend.daysLeft,
      windowEnds: o.safeToSpend.windowEnds,
      endsAtPayday: o.safeToSpend.windowEndsAtPayday,
      reserved: o.safeToSpend.reserved,
      shortfall: o.safeToSpend.shortfall,
    },
    salary: {
      hasPlan: Boolean(plan),
      employerName: plan?.employerName ?? null,
      expectedAmount: plan?.expectedAmount ?? null,
      expectedDay: plan?.expectedDay ?? null,
      automatic: Boolean(plan?.autoAllocate),
      nextPayday: o.salary.nextPayday,
      splits: (o.salary.preview?.splits ?? []).map((s) => ({ label: s.label, destination: s.destination, amount: s.amount })),
      leftToSpend: o.salary.preview?.remaining ?? null,
      lastSalary: last
        ? {
            amount: last.amount,
            receivedAt: last.receivedAt.slice(0, 10),
            status: last.status,
            splits: last.allocations,
            leftToSpend:
              Math.round(
                (last.amount -
                  last.allocations
                    .filter((a) => a.status === "moved" || a.status === "set_aside")
                    .reduce((sum, a) => sum + a.amount, 0)) *
                  100,
              ) / 100,
          }
        : null,
      suggestion: o.salary.candidates[0]
        ? {
            payerName: o.salary.candidates[0].payerName,
            typicalAmount: o.salary.candidates[0].typicalAmount,
            typicalDay: o.salary.candidates[0].typicalDay,
          }
        : null,
    },
    bills: o.bills
      .filter((b) => b.isActive)
      .slice(0, 12)
      .map((b) => ({ name: b.name, amount: b.amount, dueDate: b.nextDueDate, state: b.state, frequency: b.frequency })),
    customBudgets: o.customCategories.map((c) => ({ name: c.name, limit: c.monthlyLimit, spent: c.spent })),
    insights: o.insights.slice(0, 6).map((i) => ({ title: i.title, body: i.body })),
    categoryHistory: {
      months: o.month.categoryHistory.months,
      rows: o.month.categoryHistory.rows.map((r) => ({ label: r.label, byMonth: r.byMonth, total: r.total })),
    },
  };
}
