import { and, eq, gt, inArray, lte, ne, or, isNull, sql } from "drizzle-orm";
import { subscriptions, users, wallets, type Subscription } from "@workspace/db";
import { db } from "../db.js";

type Database = typeof db;
import { notifyUser } from "../notifications/notifyUser.js";
import { queueEmail } from "../email/outbox.js";
import { formatNaira, subscriptionTopUpEmailHtml } from "../email.js";
import {
  DUNNING_WINDOW_HOURS,
  PRE_DEBIT_WARNING_HOURS,
  SUBSCRIPTION_STATUS,
  cycleKeyFor,
} from "./policy.js";

export interface PreDebitSweepResult {
  scanned: number;
  warned: number;
  funded: number;
  alreadyWarned: number;
  failed: number;
}

interface UpcomingRow {
  subscription: Subscription;
  userId: string | null;
  email: string | null;
  firstName: string | null;
  balance: string | null;
}

async function findUpcoming(
  database: Database,
  now: Date,
  horizon: Date,
  limit: number,
): Promise<UpcomingRow[]> {
  const rows = await database
    .select({
      subscription: subscriptions,
      userId: wallets.userId,
      balance: wallets.balance,
      email: users.email,
      firstName: users.firstName,
    })
    .from(subscriptions)
    .innerJoin(wallets, eq(wallets.id, subscriptions.walletId))
    .leftJoin(users, eq(users.id, wallets.userId))
    .where(
      and(
        eq(subscriptions.isActive, true),
        inArray(subscriptions.status, [SUBSCRIPTION_STATUS.ACTIVE, SUBSCRIPTION_STATUS.PAST_DUE]),
        gt(subscriptions.nextPaymentDate, now),
        lte(subscriptions.nextPaymentDate, horizon),
      ),
    )
    .limit(limit);

  return rows as UpcomingRow[];
}

export async function runPreDebitSweep(
  opts: { now?: Date; database?: Database; limit?: number } = {},
): Promise<PreDebitSweepResult> {
  const database = opts.database ?? db;
  const now = opts.now ?? new Date();
  const limit = opts.limit ?? 500;
  const horizon = new Date(now.getTime() + PRE_DEBIT_WARNING_HOURS * 60 * 60 * 1000);

  const result: PreDebitSweepResult = { scanned: 0, warned: 0, funded: 0, alreadyWarned: 0, failed: 0 };

  const rows = await findUpcoming(database, now, horizon, limit);

  for (const row of rows) {
    const sub = row.subscription;
    try {
      const cycleKey = cycleKeyFor(sub.nextPaymentDate);

      if (sub.lastWarnedCycleKey === cycleKey) {
        result.alreadyWarned += 1;
        continue;
      }

      result.scanned += 1;

      const amount = Number.parseFloat(sub.amount);
      const balance = Number.parseFloat(row.balance ?? "0");
      if (!Number.isFinite(amount) || amount <= 0) continue;

      if (Number.isFinite(balance) && balance >= amount) {
        result.funded += 1;
        continue;
      }

      const shortfall = Math.max(amount - (Number.isFinite(balance) ? balance : 0), 0);

      const claimed = await database
        .update(subscriptions)
        .set({ lastWarnedCycleKey: cycleKey, updatedAt: now })
        .where(
          and(
            eq(subscriptions.id, sub.id),
            or(isNull(subscriptions.lastWarnedCycleKey), ne(subscriptions.lastWarnedCycleKey, cycleKey)),
          ),
        )
        .returning({ id: subscriptions.id });

      if (claimed.length === 0) {
        result.alreadyWarned += 1;
        continue;
      }

      const dueAt = new Date(sub.nextPaymentDate);
      const hoursAway = Math.max(Math.round((dueAt.getTime() - now.getTime()) / 3_600_000), 1);
      const whenLabel = hoursAway <= 1 ? "within the hour" : `in about ${hoursAway} hours`;

      if (row.userId) {
        await notifyUser({
          userId: row.userId,
          title: `Top up for ${sub.name}`,
          body:
            `${sub.name} renews ${whenLabel} at ${formatNaira(amount)}. ` +
            `You are ${formatNaira(shortfall)} short — top up to keep it running.`,
          type: "warning",
          channelId: "transactions",
          data: { url: "/subscriptions" },
          dedupeKey: `sub-predebit:${sub.id}:${cycleKey}`,
        });
      }

      if (row.email) {
        await queueEmail({
          dedupeKey: `sub-predebit:${sub.id}:${cycleKey}`,
          to: row.email,
          userId: row.userId ?? null,
          category: "subscription_predebit",
          subject: `Action needed: top up ${formatNaira(shortfall)} for ${sub.name}`,
          html: subscriptionTopUpEmailHtml({
            firstName: row.firstName || "there",
            name: sub.name,
            amount,
            balance: Number.isFinite(balance) ? balance : 0,
            shortfall,
            dueAt,
            retryWindowHours: DUNNING_WINDOW_HOURS,
          }),
        });
      }

      result.warned += 1;
    } catch (err: any) {
      result.failed += 1;
      console.error(`[Subscriptions] pre-debit warning failed for ${sub.id}: ${err?.message}`);
    }
  }

  return result;
}
