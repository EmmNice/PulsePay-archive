import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { transactions, wallets, subscriptions } from "@workspace/db";

import { db } from "../db.js";
import { storage } from "../storage.js";
import { notifyUser } from "../notifications/notifyUser.js";
import { namedPeriods } from "../ai/finPeriods.js";
import { ensureFinPlanningSchema } from "./schema.js";
import { listBudgets, budgetProgress } from "./budgets.js";
import { listGoals, goalProgress, vaultBalancesFor, markAchieved, newlyAchieved } from "./goals.js";
import { upcomingCommitments } from "./recurring.js";
import { spendByCategory, SETTLED_TRANSACTION_STATUS_LIST } from "./categorise.js";
import { evaluateAlerts } from "./alertRules.js";
import { decideAlert, weekAgo, type AlertCandidate, type SuppressionReason } from "./alertPolicy.js";

const BATCH_LIMIT = 200;

export interface WatchOutcome {
  considered: number;
  sent: number;
  suppressed: Partial<Record<SuppressionReason, number>>;
}

async function customersToConsider(): Promise<string[]> {
  const result = await db.execute<{ user_id: string }>(sql`
    SELECT user_id FROM fin_budgets
    UNION
    SELECT user_id FROM fin_goals WHERE achieved_at IS NULL
    LIMIT ${BATCH_LIMIT}
  `);
  return (result.rows as any[]).map((r) => String(r.user_id));
}

async function historyFor(userId: string, now: Date) {
  const since = weekAgo(now);
  const recent = await db.execute<{ sent_at: string }>(sql`
    SELECT sent_at FROM fin_alerts_sent
      WHERE user_id = ${userId} AND sent_at >= ${since.toISOString()}
      ORDER BY sent_at DESC
  `);
  const rows = recent.rows as any[];

  const reported = await db.execute<{ rule: string; dedupe_key: string }>(sql`
    SELECT rule, dedupe_key FROM fin_alerts_sent WHERE user_id = ${userId}
  `);

  return {
    sentInLastWeek: rows.length,
    lastSentAt: rows.length ? new Date(rows[0].sent_at) : null,
    alreadyReported: new Set(
      (reported.rows as any[]).map((r) => `${r.rule}:${r.dedupe_key}`),
    ),
  };
}

async function claim(userId: string, candidate: AlertCandidate): Promise<boolean> {
  const result = await db.execute<{ id: number }>(sql`
    INSERT INTO fin_alerts_sent (user_id, rule, dedupe_key)
    VALUES (${userId}, ${candidate.rule}, ${candidate.dedupeKey})
    ON CONFLICT (user_id, rule, dedupe_key) DO NOTHING
    RETURNING id
  `);
  return (result.rows as any[]).length > 0;
}

async function loadState(userId: string, now: Date) {
  const [wallet] = await db.select().from(wallets).where(eq(wallets.userId, userId));
  if (!wallet) return null;

  const periods = namedPeriods(now);
  const txs = await db
    .select({
      type: transactions.type,
      direction: transactions.direction,
      amount: transactions.amount,
      createdAt: transactions.createdAt,
      note: transactions.note,
    })
    .from(transactions)
    .where(
      and(
        storage.walletStatementScope(wallet.id),
        gte(transactions.createdAt, periods.lastMonth.from),
        inArray(transactions.status, SETTLED_TRANSACTION_STATUS_LIST),
      ),
    )
    .orderBy(desc(transactions.createdAt))
    .limit(600);

  const inWindow = (from: Date, to: Date) =>
    txs.filter((t) => {
      const at = t.createdAt instanceof Date ? t.createdAt : new Date(String(t.createdAt));
      return !Number.isNaN(at.getTime()) && at >= from && at < to;
    });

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
    .where(eq(subscriptions.walletId, wallet.id));

  const goals = await listGoals(userId);

  return {
    balance: Number(wallet.balance) || 0,
    budgets: budgetProgress(await listBudgets(userId), txs, now),
    goals: goalProgress({ goals, vaultBalances: await vaultBalancesFor(userId), now }),
    commitments: upcomingCommitments(subs, now),
    thisMonthByCategory: new Map(
      spendByCategory(inWindow(periods.thisMonth.from, periods.thisMonth.to)).map((r) => [r.key, r.total]),
    ),
    lastMonthByCategory: new Map(
      spendByCategory(inWindow(periods.lastMonth.from, periods.lastMonth.to)).map((r) => [r.key, r.total]),
    ),
  };
}

export async function runFinWatch(now: Date = new Date()): Promise<WatchOutcome> {
  const outcome: WatchOutcome = { considered: 0, sent: 0, suppressed: {} };
  await ensureFinPlanningSchema();

  let userIds: string[] = [];
  try {
    userIds = await customersToConsider();
  } catch (e: any) {
    console.error(`[Fin watch] could not list customers: ${e?.message}`);
    return outcome;
  }

  for (const userId of userIds) {
    outcome.considered += 1;
    try {
      const state = await loadState(userId, now);
      if (!state) continue;

      for (const g of newlyAchieved(state.goals)) {
        await markAchieved(userId, g.id).catch(() => {});
      }

      const candidates = evaluateAlerts(state, now);
      const decision = decideAlert(candidates, await historyFor(userId, now), now);

      if (!decision.send) {
        const reason = decision.reason as SuppressionReason;
        outcome.suppressed[reason] = (outcome.suppressed[reason] ?? 0) + 1;
        continue;
      }

      if (!(await claim(userId, decision.send))) continue;

      await notifyUser({
        userId,
        title: decision.send.title,
        body: decision.send.body,
        type: decision.send.rule === "goal_reached" ? "success" : "warning",
        channelId: "general",
        data: { url: decision.send.route },
        dedupeKey: `fin:${userId}:${decision.send.rule}:${decision.send.dedupeKey}`,
      });
      outcome.sent += 1;
    } catch (e: any) {
      console.error(`[Fin watch] ${userId}: ${e?.message}`);
    }
  }

  return outcome;
}
