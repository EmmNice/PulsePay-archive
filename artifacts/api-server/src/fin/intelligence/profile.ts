/*
 * The customer's financial profile, assembled fresh for every message from the records Fin is
 * already allowed to read (see fin/dataAccess.ts). Nothing here is stored: the profile is rebuilt
 * each turn, so it follows the customer's circumstances as they change.
 *
 * Every value carries where it came from, because "your salary is ₦350,000" means something
 * different when PulsePay saw it arrive than when the customer typed it into a form, and Fin is
 * required to say which.
 */

import type { FinancialContext } from "../../ai/prompts/fin.js";
import type { StoredDebt } from "../debts.js";
import { fromKobo, toKobo } from "./money.js";

export type Provenance =
  /** Read from PulsePay's own ledger or account data. */
  | "records"
  /** Something the customer set up or told us: a salary plan, a stated income, a debt. */
  | "customer"
  /** Worked out from records, e.g. an average over several months. */
  | "derived";

export interface ProfileValue {
  value: number;
  source: Provenance;
  /** How it was obtained, in words the customer would understand. */
  basis: string;
}

export interface FinancialProfile {
  asOf: string;
  balance: ProfileValue;
  monthlyIncome: ProfileValue | null;
  /** True when a regular salary is set up or has been seen arriving. */
  salaried: boolean;
  nextPayday: string | null;
  monthlySpending: ProfileValue | null;
  /** Known recurring costs per month: tracked bills plus recurring payments, converted to monthly. */
  monthlyCommitments: ProfileValue;
  safeToSpend: ProfileValue | null;
  daysToNextIncome: number | null;
  savings: ProfileValue;
  debts: Array<{ name: string; balance: number; monthlyRatePct: number; minimumPayment: number }>;
  debtTotal: number;
  debtMinimums: number;
  goals: Array<{ name: string; target: number; saved: number | null; targetDate: string | null; perMonth: number | null }>;
  /** Complete months of history behind the averages. Fewer than three makes them weak. */
  monthsObserved: number;
  /** What Fin does not know about this customer, so the planner can ask rather than guess. */
  gaps: string[];
}

const PER_MONTH: Record<string, number> = {
  weekly: 52 / 12,
  monthly: 1,
  quarterly: 1 / 3,
  yearly: 1 / 12,
  annually: 1 / 12,
  daily: 365 / 12,
};

function monthlyEquivalent(amount: number, frequency: string): number {
  const factor = PER_MONTH[String(frequency).toLowerCase()] ?? 1;
  return fromKobo(Math.round(toKobo(amount) * factor));
}

export function buildFinancialProfile(
  ctx: FinancialContext,
  extras: { statedMonthlyIncome?: number | null; debts?: readonly StoredDebt[] } = {},
): FinancialProfile {
  const gaps: string[] = [];
  const mm = ctx.moneyManager;
  const history = ctx.monthlyHistory;

  // Income, best evidence first: a salary PulsePay saw arrive, then a plan the customer set up, then
  // what they told Fin, then the average of money in.
  let monthlyIncome: ProfileValue | null = null;
  if (mm?.salary.lastSalary) {
    monthlyIncome = {
      value: mm.salary.lastSalary.amount,
      source: "records",
      basis: `last salary received ${mm.salary.lastSalary.receivedAt.slice(0, 10)}`,
    };
  } else if (mm?.salary.hasPlan && mm.salary.expectedAmount) {
    monthlyIncome = { value: mm.salary.expectedAmount, source: "customer", basis: "salary plan in Money Manager" };
  } else if (extras.statedMonthlyIncome) {
    monthlyIncome = { value: extras.statedMonthlyIncome, source: "customer", basis: "monthly income you told Fin" };
  } else if (history?.averageMonthlyIncome && history.completeMonthsObserved >= 2) {
    monthlyIncome = {
      value: Math.round(history.averageMonthlyIncome),
      source: "derived",
      basis: `average money in over ${history.completeMonthsObserved} complete months (includes any transfers in, not only salary)`,
    };
  } else {
    gaps.push("monthly income");
  }

  const monthlySpending: ProfileValue | null =
    history?.averageMonthlySpend && history.completeMonthsObserved >= 1
      ? {
          value: Math.round(history.averageMonthlySpend),
          source: "derived",
          basis: `average money out over ${history.completeMonthsObserved} complete month${history.completeMonthsObserved === 1 ? "" : "s"}`,
        }
      : null;
  if (!monthlySpending) gaps.push("monthly spending history");

  let commitmentsKobo = 0;
  const commitmentParts: string[] = [];
  for (const b of mm?.bills ?? []) {
    commitmentsKobo += toKobo(monthlyEquivalent(b.amount, b.frequency));
  }
  if (mm?.bills?.length) commitmentParts.push(`${mm.bills.length} tracked bill${mm.bills.length === 1 ? "" : "s"}`);
  for (const c of ctx.commitments ?? []) {
    commitmentsKobo += toKobo(monthlyEquivalent(c.amount, c.frequency));
  }
  if (ctx.commitments?.length) commitmentParts.push(`${ctx.commitments.length} recurring payment${ctx.commitments.length === 1 ? "" : "s"}`);

  const savingsTotal = ctx.vaults?.totalSaved ?? 0;
  const debts = (extras.debts ?? []).map((d) => ({
    name: d.name,
    balance: d.balance,
    monthlyRatePct: d.monthlyRatePct,
    minimumPayment: d.minimumPayment,
  }));
  if (!debts.length) gaps.push("debts (none recorded; Fin cannot see loans held elsewhere)");

  let daysToNextIncome: number | null = null;
  const nextPayday = mm?.salary.nextPayday ?? null;
  if (nextPayday) {
    const diff = Math.round((Date.parse(`${nextPayday}T00:00:00Z`) - Date.parse(`${ctx.asOf.date}T00:00:00Z`)) / 86_400_000);
    if (Number.isFinite(diff) && diff >= 0) daysToNextIncome = diff;
  }

  return {
    asOf: ctx.asOf.date,
    balance: { value: ctx.balance, source: "records", basis: "wallet balance now" },
    monthlyIncome,
    salaried: Boolean(mm?.salary.hasPlan || mm?.salary.lastSalary),
    nextPayday,
    monthlySpending,
    monthlyCommitments: {
      value: fromKobo(commitmentsKobo),
      source: commitmentParts.length ? "records" : "derived",
      basis: commitmentParts.length ? `${commitmentParts.join(" and ")}, converted to a monthly amount` : "no tracked bills or recurring payments",
    },
    safeToSpend: mm
      ? { value: mm.safeToSpend.amount, source: "derived", basis: `Money Manager safe-to-spend until ${mm.safeToSpend.windowEnds}` }
      : null,
    daysToNextIncome,
    savings: { value: savingsTotal, source: "records", basis: "total in your Vaults" },
    debts,
    debtTotal: fromKobo(debts.reduce((s, d) => s + toKobo(d.balance), 0)),
    debtMinimums: fromKobo(debts.reduce((s, d) => s + toKobo(d.minimumPayment), 0)),
    goals: (ctx.goals ?? []).filter((g) => !g.achieved).map((g) => ({
      name: g.name,
      target: g.target,
      saved: g.saved,
      targetDate: g.targetDate,
      perMonth: g.perMonth,
    })),
    monthsObserved: history?.completeMonthsObserved ?? 0,
    gaps,
  };
}
