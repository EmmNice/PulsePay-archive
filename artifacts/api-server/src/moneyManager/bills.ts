import { lagosYmd } from "@workspace/statement-period";

/**
 * Bills the customer tracks: rent, school fees, DStv, a loan repayment, anything with a due date.
 *
 * Tracking a bill never moves money. Paying it goes through the existing payment screens, each with
 * its own PIN check, and a payment that matches the bill marks it paid automatically.
 */

export type BillFrequency = "weekly" | "monthly" | "quarterly" | "yearly";
export const BILL_FREQUENCIES: readonly BillFrequency[] = ["weekly", "monthly", "quarterly", "yearly"];

/** Bill categories, keyed to the transaction categories in fin/categorise.ts where one exists. */
export const BILL_CATEGORIES = [
  { key: "rent", label: "Rent" },
  { key: "electricity", label: "Electricity" },
  { key: "cable", label: "Cable TV" },
  { key: "data", label: "Internet and data" },
  { key: "airtime", label: "Airtime" },
  { key: "school", label: "School fees" },
  { key: "loan", label: "Loan repayment" },
  { key: "insurance", label: "Insurance" },
  { key: "transfers", label: "Family and dues" },
  { key: "other", label: "Other" },
] as const;

export type BillCategory = (typeof BILL_CATEGORIES)[number]["key"];

export function isBillCategory(v: unknown): v is BillCategory {
  return BILL_CATEGORIES.some((c) => c.key === v);
}

export function billCategoryLabel(key: string): string {
  return BILL_CATEGORIES.find((c) => c.key === key)?.label ?? "Other";
}

export interface Bill {
  id: number;
  name: string;
  category: string;
  amount: number;
  frequency: BillFrequency;
  /** YYYY-MM-DD, a calendar date in Lagos. */
  nextDueDate: string;
  remindDays: number;
  lastPaidAt: string | null;
  isActive: boolean;
}

export type BillState = "overdue" | "due_today" | "due_soon" | "upcoming";

const DAY_MS = 86_400_000;

export function daysBetween(fromYmd: string, toYmd: string): number {
  return Math.round((Date.parse(`${toYmd}T00:00:00Z`) - Date.parse(`${fromYmd}T00:00:00Z`)) / DAY_MS);
}

/** The following due date. Month-based bills keep their day, clamped to the month's length. */
export function advanceDueDate(ymd: string, frequency: BillFrequency, anchorDay?: number): string {
  const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
  if (frequency === "weekly") {
    return new Date(Date.UTC(y, m - 1, d) + 7 * DAY_MS).toISOString().slice(0, 10);
  }
  const step = frequency === "monthly" ? 1 : frequency === "quarterly" ? 3 : 12;
  const target = new Date(Date.UTC(y, m - 1 + step, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(anchorDay ?? d, last));
  return target.toISOString().slice(0, 10);
}

export function billState(bill: Pick<Bill, "nextDueDate" | "remindDays">, today: string): BillState {
  const days = daysBetween(today, bill.nextDueDate);
  if (days < 0) return "overdue";
  if (days === 0) return "due_today";
  if (days <= Math.max(bill.remindDays, 3)) return "due_soon";
  return "upcoming";
}

/** Whether a reminder for the bill's current due date should go out today. */
export function reminderDue(bill: Pick<Bill, "nextDueDate" | "remindDays" | "isActive">, today: string): boolean {
  if (!bill.isActive) return false;
  const days = daysBetween(today, bill.nextDueDate);
  return days >= 0 && days <= bill.remindDays;
}

/** Every due date of the bill that falls on or before `untilYmd`, starting from its next one. */
export function dueDatesUntil(bill: Pick<Bill, "nextDueDate" | "frequency">, untilYmd: string): string[] {
  const out: string[] = [];
  const anchor = Number(bill.nextDueDate.slice(8, 10));
  let due = bill.nextDueDate;
  while (due <= untilYmd && out.length < 60) {
    out.push(due);
    due = advanceDueDate(due, bill.frequency, anchor);
  }
  return out;
}

export interface PaymentLike {
  id: number;
  category: string;
  amount: number;
  /** YYYY-MM-DD in Lagos. */
  date: string;
}

/**
 * A payment that settles the bill's current due date: same category, an amount within 10%, made
 * no more than 10 days before the due date or any time after it. Bills in "other" categories have
 * no matching transaction type and are marked paid by the customer.
 */
export function findMatchingPayment(
  bill: Pick<Bill, "category" | "amount" | "nextDueDate" | "lastPaidAt">,
  payments: readonly PaymentLike[],
): PaymentLike | null {
  const earliest = new Date(Date.parse(`${bill.nextDueDate}T00:00:00Z`) - 10 * DAY_MS).toISOString().slice(0, 10);
  const lastPaid = bill.lastPaidAt ? lagosYmd(new Date(bill.lastPaidAt)) : null;
  for (const p of payments) {
    if (p.category !== bill.category) continue;
    if (p.date < earliest) continue;
    if (lastPaid && p.date <= lastPaid) continue;
    if (Math.abs(p.amount - bill.amount) > bill.amount * 0.1) continue;
    return p;
  }
  return null;
}

export function validateBill(input: Record<string, unknown>): string | null {
  const name = String(input.name ?? "").trim();
  if (!name) return "Give the bill a name.";
  if (name.length > 60) return "Keep the bill name under 60 characters.";
  if (!isBillCategory(input.category)) return "Choose a category for the bill.";
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) return "Enter the bill amount.";
  if (amount > 100_000_000) return "That amount is larger than this account supports.";
  if (!BILL_FREQUENCIES.includes(input.frequency as BillFrequency)) return "Choose how often the bill is due.";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(input.nextDueDate ?? "")) || Number.isNaN(Date.parse(String(input.nextDueDate)))) {
    return "Choose the next due date.";
  }
  if (input.remindDays !== undefined) {
    const r = Number(input.remindDays);
    if (!Number.isInteger(r) || r < 0 || r > 14) return "Reminders can be 0 to 14 days before.";
  }
  return null;
}
