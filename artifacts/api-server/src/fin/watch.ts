/**
 * The sweep: find customers with something worth hearing, and tell at most one thing to each.
 *
 * ## Shape of this file
 *
 * Everything that decides anything lives elsewhere and is pure — `alertRules.ts` says what is
 * true, `alertPolicy.ts` says whether it may be sent. This module only does the parts that
 * need a database: find candidates cheaply, load their state, claim the slot, hand off to
 * `notifyUser`. That split is why the cap can be tested by calling a function rather than by
 * standing up a Postgres and a push transport and hoping.
 *
 * ## Why it only looks at customers who opted in by acting
 *
 * The sweep starts from `fin_budgets` and `fin_goals`, not from `users`. A customer who has
 * never set a budget or a goal has not asked Fin to watch anything, and sending them an
 * unsolicited observation about their spending is the behaviour that gets an app's
 * notifications turned off wholesale — taking the transaction alerts with them.
 *
 * The two rules that could in principle apply to everybody, an unaffordable scheduled payment
 * and a category spike, are deliberately included only for this same group. That is a real
 * limitation and it is the right first version: it means nobody is interrupted by Fin who has
 * not first used it.
 *
 * ## The claim happens before the send
 *
 * `INSERT ... ON CONFLICT DO NOTHING RETURNING id` against the unique index on
 * (user_id, rule, dedupe_key) is what makes the slot atomic. Two overlapping sweeps — a slow
 * one and the next tick — would both otherwise see no history and both notify. The insert is
 * the claim; the loser gets no row back and sends nothing.
 *
 * A send that fails after the claim means the customer is not told about that situation. That
 * is the right way round: a lost alert is a missed nicety, and a double alert is the thing
 * that makes somebody distrust the app.
 */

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

/** How many customers one sweep will look at. */
const BATCH_LIMIT = 200;

export interface WatchOutcome {
  considered: number;
  sent: number;
  suppressed: Partial<Record<SuppressionReason, number>>;
}

/**
 * Customers who have asked Fin to watch something.
 *
 * A union rather than two passes, so a customer with both a budget and a goal is considered
 * once. The limit is on the sweep as a whole: an unbounded scan on a timer is how a background
 * job becomes an outage as a product grows.
 */
async function customersToConsider(): Promise<string[]> {
  const result = await db.execute<{ user_id: string }>(sql`
    SELECT user_id FROM fin_budgets
    UNION
    SELECT user_id FROM fin_goals WHERE achieved_at IS NULL
    LIMIT ${BATCH_LIMIT}
  `);
  return (result.rows as any[]).map((r) => String(r.user_id));
}

/** What has already been said to this customer, and how recently. */
async function historyFor(userId: string, now: Date) {
  const since = weekAgo(now);
  const recent = await db.execute<{ sent_at: string }>(sql`
    SELECT sent_at FROM fin_alerts_sent
      WHERE user_id = ${userId} AND sent_at >= ${since.toISOString()}
      ORDER BY sent_at DESC
  `);
  const rows = recent.rows as any[];

  /*
   * Reported situations are read WITHOUT the week cutoff.
   *
   * A budget that went over on the 2nd is still over on the 25th, and the candidate is
   * regenerated on every sweep. Scoping this to seven days would mean the same budget is
   * announced again every week for as long as it stays over.
   */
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

/** Claim the slot. Returns false when another sweep got there first. */
async function claim(userId: string, candidate: AlertCandidate): Promise<boolean> {
  const result = await db.execute<{ id: number }>(sql`
    INSERT INTO fin_alerts_sent (user_id, rule, dedupe_key)
    VALUES (${userId}, ${candidate.rule}, ${candidate.dedupeKey})
    ON CONFLICT (user_id, rule, dedupe_key) DO NOTHING
    RETURNING id
  `);
  return (result.rows as any[]).length > 0;
}

/** Everything the rules need, for one customer. */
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
    /*
     * Settled rows only — the same predicate the conversation uses.
     *
     * The watch is the half of Fin that speaks without being asked, so an unsettled row
     * counted here does not just produce a wrong answer, it produces an unprompted push
     * about money that never moved: a declined bill keeps its full-value debit row (status
     * `refunded`) and was enough on its own to push "you have hit your Electricity budget".
     * The threshold in alertRules.ts is shared with the conversation, so the inputs have to
     * be filtered identically or the two halves of Fin disagree about the same month.
     */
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

/**
 * One pass.
 *
 * Never throws: it runs on a timer via `scheduleCronJob`, which swallows errors anyway, and a
 * failure for one customer must not stop the rest of the batch being considered.
 */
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

      /*
       * Reaching a goal is recorded whether or not the alert is sent.
       *
       * Otherwise a goal completed during quiet hours stays "newly achieved" and the sweep
       * re-evaluates it every hour until it happens to run at a permitted time — and the
       * customer's goal shows as unachieved in the meantime, which is simply wrong.
       */
      // `newlyAchieved` owns the predicate. It was re-implemented inline here, which meant two
      // definitions of "reached its target" that could drift — and the module that owns goals is
      // the right place for it to live.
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

      /*
       * `general` rather than `transactions`: on Android the transactions channel is max
       * importance, which is right for money leaving an account and wrong for an observation
       * about a budget. A customer who cannot tell the two apart will mute both.
       */
      await notifyUser({
        userId,
        title: decision.send.title,
        body: decision.send.body,
        type: decision.send.rule === "goal_reached" ? "success" : "warning",
        channelId: "general",
        data: { url: decision.send.route },
        // Matches the claim, so `push_outbox`'s own dedupe agrees with ours.
        dedupeKey: `fin:${userId}:${decision.send.rule}:${decision.send.dedupeKey}`,
      });
      outcome.sent += 1;
    } catch (e: any) {
      console.error(`[Fin watch] ${userId}: ${e?.message}`);
    }
  }

  return outcome;
}
