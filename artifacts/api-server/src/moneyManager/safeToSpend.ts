import { lagosYmd } from "@workspace/statement-period";

/**
 * Safe-to-spend: what is left of the wallet balance once everything already promised is put aside.
 *
 * Promised means, up to the next payday (or 30 days when there is no salary plan):
 *   - bills the customer tracks, every due date in the window;
 *   - recurring payments PulsePay will collect (subscriptions);
 *   - automatic Vault savings that will run;
 *   - money the salary plan keeps aside for this pay cycle.
 *
 * Nothing is reserved or moved by this calculation. It is a number to plan with.
 */

export interface Obligation {
  label: string;
  amount: number;
  /** YYYY-MM-DD in Lagos. */
  dueDate: string;
  kind: "bill" | "subscription" | "savings";
}

export interface SafeToSpendInput {
  balance: number;
  /** YYYY-MM-DD in Lagos. */
  today: string;
  /** YYYY-MM-DD in Lagos, or null when there is no salary plan. */
  nextPayday: string | null;
  obligations: readonly Obligation[];
  /** Kept aside by the salary plan for the current pay cycle. */
  setAside: number;
}

export interface SafeToSpend {
  balance: number;
  safeToSpend: number;
  perDay: number;
  daysLeft: number;
  windowEnds: string;
  windowEndsAtPayday: boolean;
  reserved: { bills: number; subscriptions: number; savings: number; setAside: number; total: number };
  /** How much more is promised than the balance holds; 0 when the balance covers it. */
  shortfall: number;
  obligations: Obligation[];
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export const DEFAULT_WINDOW_DAYS = 30;

export function addDays(ymd: string, days: number): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

export function computeSafeToSpend(input: SafeToSpendInput): SafeToSpend {
  const windowEnds =
    input.nextPayday && input.nextPayday > input.today ? input.nextPayday : addDays(input.today, DEFAULT_WINDOW_DAYS);
  // Obligations due on payday itself are paid from the new salary, so the window stops the day before.
  const inWindow = input.obligations
    .filter((o) => o.amount > 0 && o.dueDate >= input.today && o.dueDate < windowEnds)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));

  const sum = (kind: Obligation["kind"]) =>
    round2(inWindow.filter((o) => o.kind === kind).reduce((s, o) => s + o.amount, 0));
  const bills = sum("bill");
  const subscriptions = sum("subscription");
  const savings = sum("savings");
  const setAside = round2(Math.max(0, input.setAside));
  const total = round2(bills + subscriptions + savings + setAside);

  const balance = round2(Math.max(0, input.balance));
  const free = round2(balance - total);
  const daysLeft = Math.max(1, Math.round((Date.parse(`${windowEnds}T00:00:00Z`) - Date.parse(`${input.today}T00:00:00Z`)) / 86_400_000));
  const safe = Math.max(0, free);

  return {
    balance,
    safeToSpend: safe,
    perDay: round2(Math.floor((safe / daysLeft) * 100) / 100),
    daysLeft,
    windowEnds,
    windowEndsAtPayday: Boolean(input.nextPayday && input.nextPayday > input.today),
    reserved: { bills, subscriptions, savings, setAside, total },
    shortfall: free < 0 ? round2(-free) : 0,
    obligations: inWindow,
  };
}

/** Every run of an automatic Vault saving between `fromYmd` (inclusive) and `untilYmd` (exclusive). */
export function autoFundRuns(
  schedule: { nextRunAt: Date; frequency: "daily" | "weekly" | "monthly" },
  fromYmd: string,
  untilYmd: string,
): string[] {
  const out: string[] = [];
  let at = new Date(schedule.nextRunAt.getTime());
  for (let i = 0; i < 400; i++) {
    const ymd = lagosYmd(at);
    if (ymd >= untilYmd) break;
    if (ymd >= fromYmd) out.push(ymd);
    if (schedule.frequency === "daily") at = new Date(at.getTime() + 86_400_000);
    else if (schedule.frequency === "weekly") at = new Date(at.getTime() + 7 * 86_400_000);
    else at = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, at.getUTCDate(), at.getUTCHours(), at.getUTCMinutes()));
  }
  return out;
}
