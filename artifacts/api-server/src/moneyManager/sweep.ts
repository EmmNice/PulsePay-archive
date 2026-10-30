import { sql } from "drizzle-orm";
import { lagosParts, lagosYmd } from "@workspace/statement-period";

import { db } from "../db.js";
import { getControlBool } from "../controls.js";
import { categorise, netMoneyFlow } from "../fin/categorise.js";
import { notifyUser, type NotifyUserInput } from "../notifications/notifyUser.js";
import { inRange, matchesCustomCategory } from "./analytics.js";
import { advanceDueDate, findMatchingPayment, reminderDue, type Bill } from "./bills.js";
import { ensureMoneyManagerSchema } from "./schema.js";
import { allocateSalaryEvent, detectSalaries, pendingSalaryEvents, type AllocationResult } from "./salaryRun.js";
import { listBills, listCategories, loadLedgerRows, markBillPaid, walletFor } from "./store.js";

/**
 * The Money Manager background job, run every ten minutes by app.ts.
 *
 * Each step is safe to repeat. Salary splits are claimed per split (see salaryRun.ts), and every
 * notification carries a dedupe key, so a second run in the same window sends nothing new.
 */

export interface SweepOutcome {
  enabled: boolean;
  salariesDetected: number;
  salariesProcessed: number;
  billsPaid: number;
  reminders: number;
  budgetAlerts: number;
  summaries: number;
}

const ROUTE = "/money-manager";

/**
 * Send a notification once per dedupe key. notifyUser deduplicates the push but writes the
 * in-app record every time, so the key is claimed here first. Returns true when it was sent now.
 */
export async function notifyOnce(input: NotifyUserInput): Promise<boolean> {
  const claimed = await db.execute(sql`
    INSERT INTO mm_notices (dedupe_key, user_id) VALUES (${input.dedupeKey}, ${input.userId})
    ON CONFLICT (dedupe_key) DO NOTHING RETURNING dedupe_key
  `);
  if (!(claimed.rows as any[]).length) return false;
  await notifyUser(input);
  return true;
}
const naira = (n: number) => `₦${n.toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;

/** Reminders and summaries are not sent at night, Lagos time. */
export function isDaytimeInLagos(now: Date): boolean {
  const hour = new Date(now.getTime() + 60 * 60_000).getUTCHours();
  return hour >= 7 && hour < 21;
}

export async function runMoneyManagerSweep(now: Date = new Date()): Promise<SweepOutcome> {
  const outcome: SweepOutcome = {
    enabled: true,
    salariesDetected: 0,
    salariesProcessed: 0,
    billsPaid: 0,
    reminders: 0,
    budgetAlerts: 0,
    summaries: 0,
  };
  if (!(await getControlBool("money_manager_enabled"))) {
    outcome.enabled = false;
    return outcome;
  }
  await ensureMoneyManagerSchema();

  outcome.salariesDetected = (await detectSalaries(now)).detected;

  for (const eventId of await pendingSalaryEvents()) {
    const result = await allocateSalaryEvent(eventId, { confirmedByCustomer: false });
    if (!result || result.status === "already_done") continue;
    outcome.salariesProcessed += 1;
    await notifySalary(result);
  }

  for (const userId of await usersWith(sql`SELECT DISTINCT user_id FROM mm_bills WHERE is_active`)) {
    try {
      const r = await sweepBills(userId, now);
      outcome.billsPaid += r.paid;
      outcome.reminders += r.reminders;
    } catch (e: any) {
      console.error(`[MoneyManager] bills sweep failed for a customer: ${e?.message ?? e}`);
    }
  }

  if (isDaytimeInLagos(now)) {
    for (const userId of await usersWith(sql`SELECT DISTINCT user_id FROM mm_categories WHERE monthly_limit IS NOT NULL`)) {
      outcome.budgetAlerts += await customBudgetAlerts(userId, now).catch(() => 0);
    }
    if (isSummaryTime(now)) {
      for (const userId of await usersWith(sql`
        SELECT user_id FROM mm_salary_plans UNION SELECT user_id FROM mm_bills UNION SELECT user_id FROM mm_categories
      `)) {
        outcome.summaries += await weeklySummary(userId, now).catch(() => 0);
      }
    }
  }

  return outcome;
}

async function usersWith(query: ReturnType<typeof sql>): Promise<string[]> {
  const r = await db.execute(sql`${query} LIMIT 2000`);
  return (r.rows as any[]).map((x) => String(x.user_id));
}

export function salaryMessage(r: AllocationResult): { title: string; body: string } {
  const amount = naira(r.amount);
  if (r.status === "not_authorised") {
    return {
      title: "Your salary has arrived",
      body: `${amount} came in. Open Money Manager to split it the way you planned.`,
    };
  }
  const moved = r.splits.filter((s) => s.status === "moved");
  const aside = r.splits.filter((s) => s.status === "set_aside");
  const missed = r.splits.filter((s) => s.status !== "moved" && s.status !== "set_aside");
  const parts: string[] = [];
  if (moved.length) parts.push(`${naira(moved.reduce((s, x) => s + x.amount, 0))} moved to your Vaults`);
  if (aside.length) parts.push(`${naira(aside.reduce((s, x) => s + x.amount, 0))} kept aside`);
  let body = `${amount} came in.${parts.length ? ` ${parts.join(", ")}.` : ""}`;
  if (missed.length) body += ` ${missed.map((m) => m.label).join(", ")} could not be done. Open Money Manager to try again.`;
  return { title: missed.length ? "Salary received, split not finished" : "Salary received and split", body };
}

async function notifySalary(r: AllocationResult): Promise<void> {
  const { title, body } = salaryMessage(r);
  await notifyOnce({
    userId: r.userId,
    title,
    body,
    type: r.status === "allocated" ? "success" : "info",
    channelId: "transactions",
    category: "MONEY",
    data: { url: ROUTE },
    dedupeKey: `mm-salary:${r.eventId}:${r.status}`,
  });
}

/** Payment categories that a bill category can be matched against. */
const BILL_PAYMENT_CATEGORY: Record<string, string> = {
  electricity: "electricity",
  cable: "cable",
  data: "data",
  airtime: "airtime",
  transfers: "transfers",
};

async function sweepBills(userId: string, now: Date): Promise<{ paid: number; reminders: number }> {
  const bills = (await listBills(userId)).filter((b) => b.isActive);
  if (!bills.length) return { paid: 0, reminders: 0 };
  const wallet = await walletFor(userId);
  if (!wallet) return { paid: 0, reminders: 0 };

  const rows = await loadLedgerRows(wallet.id, new Date(now.getTime() - 45 * 86_400_000), 600);
  const payments = rows
    .filter((tx) => categorise(tx).flow === "out")
    .map((tx) => ({
      id: tx.id,
      category: categorise(tx).key,
      amount: Math.abs(Number(tx.amount) || 0),
      date: lagosYmd(tx.createdAt instanceof Date ? tx.createdAt : new Date(String(tx.createdAt))),
    }));

  const today = lagosYmd(now);
  let paid = 0;
  let reminders = 0;
  for (const bill of bills) {
    const matchCategory = BILL_PAYMENT_CATEGORY[bill.category];
    const payment = matchCategory
      ? findMatchingPayment({ ...bill, category: matchCategory }, payments.filter((p) => p.category === matchCategory))
      : null;
    if (payment) {
      const next = advanceDueDate(bill.nextDueDate, bill.frequency, Number(bill.nextDueDate.slice(8, 10)));
      if (await markBillPaid(userId, bill.id, bill.nextDueDate, next, new Date(Date.parse(`${payment.date}T12:00:00Z`)))) paid += 1;
      continue;
    }
    if (isDaytimeInLagos(now) && reminderDue(bill, today) && (await sendBillReminder(userId, bill, today))) {
      reminders += 1;
    }
  }
  return { paid, reminders };
}

export function billReminderText(bill: Pick<Bill, "name" | "amount" | "nextDueDate">, today: string): string {
  const days = Math.round((Date.parse(`${bill.nextDueDate}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
  const when = days <= 0 ? "today" : days === 1 ? "tomorrow" : `in ${days} days`;
  return `${bill.name} (${naira(bill.amount)}) is due ${when}.`;
}

/** True when the reminder is new; a reminder already sent for this due date is not sent again. */
async function sendBillReminder(userId: string, bill: Bill, today: string): Promise<boolean> {
  return notifyOnce({
    userId,
    title: "Bill reminder",
    body: billReminderText(bill, today),
    type: "info",
    channelId: "general",
    category: "MONEY",
    data: { url: `${ROUTE}/bills` },
    dedupeKey: `mm-bill:${bill.id}:${bill.nextDueDate}`,
  });
}

async function customBudgetAlerts(userId: string, now: Date): Promise<number> {
  const wallet = await walletFor(userId);
  if (!wallet) return 0;
  const { year, month } = lagosParts(now);
  const monthStart = new Date(Date.UTC(year, month - 1, 1) - 60 * 60_000);
  const rows = await loadLedgerRows(wallet.id, monthStart, 1500);
  let sent = 0;
  for (const cat of await listCategories(userId)) {
    if (!cat.monthlyLimit) continue;
    const spent = rows.filter((tx) => matchesCustomCategory(tx, cat)).reduce((s, tx) => s + Math.abs(Number(tx.amount) || 0), 0);
    const state = spent > cat.monthlyLimit ? "over" : spent >= cat.monthlyLimit * 0.8 ? "approaching" : null;
    if (!state) continue;
    const sentNow = await notifyOnce({
      userId,
      title: state === "over" ? `Over your ${cat.name} budget` : `Close to your ${cat.name} budget`,
      body:
        state === "over"
          ? `You have spent ${naira(spent)} on ${cat.name} this month, over your ${naira(cat.monthlyLimit)} budget.`
          : `${naira(Math.max(0, cat.monthlyLimit - spent))} left of your ${naira(cat.monthlyLimit)} ${cat.name} budget this month.`,
      type: "warning",
      channelId: "general",
      category: "MONEY",
      data: { url: `${ROUTE}/budgets` },
      dedupeKey: `mm-budget:${userId}:${cat.id}:${year}-${month}:${state}`,
    });
    if (sentNow) sent += 1;
  }
  return sent;
}

/** Monday morning, Lagos time. */
export function isSummaryTime(now: Date): boolean {
  const lagos = new Date(now.getTime() + 60 * 60_000);
  return lagos.getUTCDay() === 1 && lagos.getUTCHours() >= 8 && lagos.getUTCHours() < 11;
}

async function weeklySummary(userId: string, now: Date): Promise<number> {
  const wallet = await walletFor(userId);
  if (!wallet) return 0;
  const todayStart = new Date(Date.parse(`${lagosYmd(now)}T00:00:00Z`) - 60 * 60_000);
  const weekStart = new Date(todayStart.getTime() - 7 * 86_400_000);
  const rows = await loadLedgerRows(wallet.id, weekStart, 1500);
  const week = netMoneyFlow(inRange(rows, weekStart, todayStart));
  if (week.counted === 0) return 0;
  const top = week.categories[0];
  const sentNow = await notifyOnce({
    userId,
    title: "Your week in money",
    body:
      `Last week you spent ${naira(week.moneyOut)} and received ${naira(week.moneyIn)}.` +
      (top ? ` Most went on ${top.label.toLowerCase()} (${naira(top.total)}).` : ""),
    type: "info",
    channelId: "general",
    category: "MONEY",
    data: { url: `${ROUTE}/analytics` },
    dedupeKey: `mm-weekly:${userId}:${lagosYmd(weekStart)}`,
  });
  return sentNow ? 1 : 0;
}
