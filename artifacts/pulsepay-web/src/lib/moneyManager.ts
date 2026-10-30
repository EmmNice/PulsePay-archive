/**
 * Money Manager on the web: response shapes and the few calculations the page draws with.
 * Every figure comes from /api/money-manager; the split preview mirrors the server's arithmetic so
 * the customer sees the result while typing, and the server recalculates on save.
 */
import { currentLagosMonth, formatYmd, lagosMonthWindow, lagosToday, lagosYmd, shiftMonth } from "@workspace/statement-period";

export interface SalaryRule {
  label: string;
  destination: "vault" | "set_aside";
  vaultId: number | null;
  mode: "percent" | "fixed";
  value: number;
}

export interface SalaryEvent {
  id: number;
  amount: number;
  payerName: string | null;
  receivedAt: string;
  status: "detected" | "allocated" | "partial" | "failed" | "not_authorised";
}

export interface Bill {
  id: number;
  name: string;
  category: string;
  categoryLabel?: string;
  amount: number;
  frequency: "weekly" | "monthly" | "quarterly" | "yearly";
  nextDueDate: string;
  remindDays: number;
  isActive: boolean;
  state?: "overdue" | "due_today" | "due_soon" | "upcoming";
}

export interface Overview {
  balance: number;
  safeToSpend: {
    safeToSpend: number;
    perDay: number;
    daysLeft: number;
    windowEnds: string;
    windowEndsAtPayday: boolean;
    reserved: { bills: number; subscriptions: number; savings: number; setAside: number; total: number };
    shortfall: number;
  };
  month: { label: string; moneyIn: number; moneyOut: number; lastMonthLabel: string; lastMonthOut: number };
  salary: {
    plan: {
      employerName: string | null;
      expectedAmount: number;
      expectedDay: number;
      autoAllocate: boolean;
      rules: Array<SalaryRule & { id: number }>;
    } | null;
    nextPayday: string | null;
    events: SalaryEvent[];
    candidates: Array<{ payerName: string; typicalAmount: number; typicalDay: number }>;
  };
  budgets: Array<{ key: string; label: string; limit: number; spent: number; state: "under" | "approaching" | "over" }>;
  customCategories: Array<{ id: number; name: string; matchTerms: string[]; monthlyLimit: number | null; spent?: number }>;
  bills: Bill[];
  goals: Array<{ id: number; name: string; target: number; saved: number | null; share: number | null; targetDate: string | null }>;
  vaults: Array<{ id: number; name: string; saved: number; target: number }>;
  insights: Array<{ kind: string; title: string; body: string; category?: string }>;
}

export interface Analytics {
  from: string;
  to: string;
  granularity: "day" | "month";
  totals: { moneyIn: number; moneyOut: number; net: number; transactionCount: number };
  series: Array<{ key: string; moneyIn: number; moneyOut: number; net: number; cumulative: number }>;
  categories: Array<{ key: string; label: string; total: number; count: number; share: number }>;
  customCategories: Array<{ id: number; name: string; spent: number; count: number }>;
  topPayees: Array<{ name: string; total: number; count: number }>;
}

export interface DrillRow {
  id: number;
  date: string;
  amount: number;
  direction: "in" | "out";
  label: string;
  description: string;
  payee: string | null;
}

export type RangeId = "this_month" | "last_month" | "three_months" | "six_months";

export const RANGES: ReadonlyArray<{ id: RangeId; label: string }> = [
  { id: "this_month", label: "This month" },
  { id: "last_month", label: "Last month" },
  { id: "three_months", label: "3 months" },
  { id: "six_months", label: "6 months" },
];

export function rangeDates(id: RangeId, now: Date = new Date()): { from: string; to: string } {
  const month = currentLagosMonth(now);
  const today = formatYmd(lagosToday(now));
  const startOf = (back: number) => {
    const k = shiftMonth(month, -back);
    return lagosYmd(lagosMonthWindow(k.year, k.month).from);
  };
  if (id === "last_month") {
    const k = shiftMonth(month, -1);
    const w = lagosMonthWindow(k.year, k.month);
    return { from: lagosYmd(w.from), to: lagosYmd(new Date(w.until.getTime() - 1)) };
  }
  if (id === "three_months") return { from: startOf(2), to: today };
  if (id === "six_months") return { from: startOf(5), to: today };
  return { from: startOf(0), to: today };
}

/** Same arithmetic as the server (moneyManager/salary.ts planSplits): kobo, in order, capped. */
export function previewSplits(salary: number, rules: readonly SalaryRule[]) {
  const total = Math.max(0, Math.round(salary * 100));
  let left = total;
  const splits = rules.map((r) => {
    const wanted = r.mode === "percent" ? Math.floor((total * r.value) / 100) : Math.round(r.value * 100);
    const amount = Math.min(Math.max(0, wanted), left);
    left -= amount;
    return { label: r.label, amount: amount / 100 };
  });
  return { splits, remaining: left / 100 };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function bucketLabel(key: string): string {
  const [, m, d] = key.split("-");
  const month = MONTHS[Number(m) - 1] ?? "";
  return d ? `${Number(d)} ${month}` : month;
}

export function canConfirmSalary(e: Pick<SalaryEvent, "status">): boolean {
  return e.status === "not_authorised" || e.status === "partial" || e.status === "failed";
}

export const BILL_CATEGORIES = [
  { value: "rent", label: "Rent" },
  { value: "electricity", label: "Electricity" },
  { value: "cable", label: "Cable TV" },
  { value: "data", label: "Internet and data" },
  { value: "airtime", label: "Airtime" },
  { value: "school", label: "School fees" },
  { value: "loan", label: "Loan repayment" },
  { value: "insurance", label: "Insurance" },
  { value: "transfers", label: "Family and dues" },
  { value: "other", label: "Other" },
];

export const FREQUENCY_LABEL: Record<Bill["frequency"], string> = {
  weekly: "Every week",
  monthly: "Every month",
  quarterly: "Every 3 months",
  yearly: "Every year",
};

/** Where "Pay" goes for each bill category on the web: the page that already pays it. */
export function payHrefFor(category: string): string {
  switch (category) {
    case "electricity":
      return "/electricity";
    case "cable":
      return "/cable";
    case "data":
      return "/data";
    case "airtime":
      return "/airtime";
    default:
      return "/transfer";
  }
}
