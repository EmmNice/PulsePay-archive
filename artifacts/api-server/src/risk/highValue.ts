import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { cardTransactions, highValueFlags, users, wallets } from "@workspace/db";
import { db } from "../db.js";
import { limitsFor, measureVelocity, normalizeTier, premiumVipGrantFrom } from "../limits.js";
import { effectiveRiskThresholds, type RiskThresholds } from "./thresholds.js";

export type HighValueTrigger =
  | "naira_single"
  | "naira_daily"
  | "naira_monthly"
  | "usd_single"
  | "usd_monthly";

export const ROLLING_30D_MS = 30 * 24 * 60 * 60 * 1000;

export function rolling30dStart(now: Date = new Date()): Date {
  return new Date(now.getTime() - ROLLING_30D_MS);
}

export async function sumUsdCardSpend(userId: string, since: Date): Promise<number> {
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${cardTransactions.amount}), '0')` })
    .from(cardTransactions)
    .where(
      and(
        eq(cardTransactions.userId, userId),
        eq(cardTransactions.currency, "USD"),
        eq(cardTransactions.type, "DEBIT"),
        eq(cardTransactions.status, "SUCCESS"),
        gte(cardTransactions.createdAt, since),
      ),
    );
  const total = Number.parseFloat(row?.total ?? "0");
  return Number.isFinite(total) ? total : 0;
}

export interface HighValueBreach {
  trigger: HighValueTrigger;
  currency: "NGN" | "USD";
  observed: number;
  threshold: number;
  atTierCeiling: boolean;
}

export function evaluateHighValue(input: {
  thresholds: RiskThresholds;
  tier: number | null | undefined;
  accountType?: string | null;
  premiumVip?: ReturnType<typeof premiumVipGrantFrom>;
  singleNgn?: number | null;
  dailyNgn?: number | null;
  monthlyNgn?: number | null;
  singleUsd?: number | null;
  monthlyUsd?: number | null;
}): HighValueBreach[] {
  const { thresholds } = input;
  const limits = limitsFor({ tier: input.tier, accountType: input.accountType, premiumVip: input.premiumVip });
  const breaches: HighValueBreach[] = [];

  const consider = (
    trigger: HighValueTrigger,
    currency: "NGN" | "USD",
    observed: number | null | undefined,
    threshold: number,
    tierAllowance: number | null,
  ) => {
    if (observed === null || observed === undefined || !Number.isFinite(observed)) return;
    if (observed < threshold) return;
    breaches.push({
      trigger,
      currency,
      observed,
      threshold,
      atTierCeiling: tierAllowance !== null && observed <= tierAllowance,
    });
  };

  consider("naira_single", "NGN", input.singleNgn, thresholds.nairaSingleTxn, limits.perTransaction);
  consider("naira_daily", "NGN", input.dailyNgn, thresholds.nairaDailyCum, limits.daily);
  consider("naira_monthly", "NGN", input.monthlyNgn, thresholds.nairaMonthlyCum, limits.daily);
  consider("usd_single", "USD", input.singleUsd, thresholds.usdSingleTxn, null);
  consider("usd_monthly", "USD", input.monthlyUsd, thresholds.usdMonthlyCum, null);

  return breaches;
}

export async function recordHighValueFlags(args: {
  userId: string;
  kycTier: number | null | undefined;
  breaches: HighValueBreach[];
}): Promise<number[]> {
  if (args.breaches.length === 0) return [];
  try {
    const created = await db
      .insert(highValueFlags)
      .values(
        args.breaches.map((b) => ({
          userId: args.userId,
          trigger: b.trigger,
          currency: b.currency,
          observedAmount: b.observed.toFixed(2),
          thresholdAmount: b.threshold.toFixed(2),
          kycTier: args.kycTier ?? null,
          atTierCeiling: b.atTierCeiling,
        })),
      )
      .onConflictDoNothing()
      .returning({ id: highValueFlags.id, trigger: highValueFlags.trigger });

    return created.map((r) => r.id);
  } catch (err) {
    console.error(
      `[Risk] could not record high-value flags for ${args.userId}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
}

export async function assessHighValue(args: {
  userId: string;
  singleNgn?: number | null;
  singleUsd?: number | null;
  now?: Date;
}): Promise<{ breaches: HighValueBreach[]; flagged: number[] }> {
  try {
    const now = args.now ?? new Date();
    const thresholds = await effectiveRiskThresholds(db);

    const [profile] = await db
      .select({
        kycTier: users.kycTier,
        accountType: users.accountType,
        premiumVipDailyNgn: users.premiumVipDailyNgn,
        premiumVipPerTxnNgn: users.premiumVipPerTxnNgn,
        premiumVipBalanceUncapped: users.premiumVipBalanceUncapped,
      })
      .from(users)
      .where(eq(users.id, args.userId));

    const [wallet] = await db
      .select({ id: wallets.id })
      .from(wallets)
      .where(eq(wallets.userId, args.userId));

    let dailyNgn: number | null = null;
    let monthlyNgn: number | null = null;
    if (wallet) {
      dailyNgn = (await measureVelocity(db, wallet.id, new Date(now.getTime() - 86_400_000))).amount;
      monthlyNgn = (await measureVelocity(db, wallet.id, rolling30dStart(now))).amount;
    }

    const monthlyUsd = await sumUsdCardSpend(args.userId, rolling30dStart(now));

    const breaches = evaluateHighValue({
      thresholds,
      tier: profile?.kycTier,
      accountType: profile?.accountType ?? null,
      premiumVip: profile ? premiumVipGrantFrom(profile) : null,
      singleNgn: args.singleNgn ?? null,
      dailyNgn,
      monthlyNgn,
      singleUsd: args.singleUsd ?? null,
      monthlyUsd,
    });

    const flagged = await recordHighValueFlags({
      userId: args.userId,
      kycTier: profile?.kycTier,
      breaches,
    });

    if (flagged.length > 0) {
      await alertHighValue(args.userId, breaches.slice(0, flagged.length), now).catch(() => {});
    }

    return { breaches, flagged };
  } catch (err) {
    console.error(
      `[Risk] high-value assessment failed for ${args.userId}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    return { breaches: [], flagged: [] };
  }
}

async function alertHighValue(
  userId: string,
  breaches: HighValueBreach[],
  now: Date,
): Promise<void> {
  const naira = breaches.filter((b) => b.currency === "NGN");
  if (naira.length === 0) return;

  const { largeTxAlertEmailHtml } = await import("../email.js");
  const { queueEmail } = await import("../email/outbox.js");

  const [recipient] = await db
    .select({ email: users.email, firstName: users.firstName })
    .from(users)
    .where(eq(users.id, userId));
  if (!recipient?.email) return;

  const worst = naira.reduce((a, b) => (b.observed > a.observed ? b : a));
  const [wallet] = await db
    .select({ balance: wallets.balance })
    .from(wallets)
    .where(eq(wallets.userId, userId));

  await queueEmail({
    dedupeKey: `high-value:${userId}:${worst.trigger}:${now.toISOString().slice(0, 10)}`,
    to: recipient.email,
    userId,
    category: "large_transaction_alert",
    subject: `Large transaction alert — ₦${worst.observed.toLocaleString("en-NG")}`,
    html: largeTxAlertEmailHtml({
      firstName: recipient.firstName || "there",
      amount: worst.observed,
      type: "debit",
      description:
        worst.trigger === "naira_single"
          ? "A single large payment from your wallet"
          : worst.trigger === "naira_daily"
            ? "Your total payments in the last 24 hours"
            : "Your total payments in the last 30 days",
      newBalance: Number.parseFloat(wallet?.balance ?? "0"),
    }),
  });
}

export interface FlagListOptions {
  status?: "open" | "reviewed" | "all";
  unusualOnly?: boolean;
  limit?: number;
  offset?: number;
}

export async function listHighValueFlags(opts: FlagListOptions = {}) {
  const status = opts.status ?? "open";
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const offset = Math.max(opts.offset ?? 0, 0);

  const conditions = [] as any[];
  if (status !== "all") conditions.push(eq(highValueFlags.status, status));
  if (opts.unusualOnly) conditions.push(eq(highValueFlags.atTierCeiling, false));

  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const rows = await db
    .select({
      id: highValueFlags.id,
      userId: highValueFlags.userId,
      trigger: highValueFlags.trigger,
      currency: highValueFlags.currency,
      observedAmount: highValueFlags.observedAmount,
      thresholdAmount: highValueFlags.thresholdAmount,
      kycTier: highValueFlags.kycTier,
      atTierCeiling: highValueFlags.atTierCeiling,
      status: highValueFlags.status,
      reviewedBy: highValueFlags.reviewedBy,
      reviewedAt: highValueFlags.reviewedAt,
      reviewNote: highValueFlags.reviewNote,
      createdAt: highValueFlags.createdAt,
      email: users.email,
      firstName: users.firstName,
      lastName: users.lastName,
      riskRating: users.riskRating,
      pndRestrictedAt: users.pndRestrictedAt,
      isSuspended: users.isSuspended,
    })
    .from(highValueFlags)
    .innerJoin(users, eq(users.id, highValueFlags.userId))
    .where(where)
    .orderBy(desc(highValueFlags.createdAt))
    .limit(limit + 1)
    .offset(offset);

  const hasMore = rows.length > limit;
  return { flags: rows.slice(0, limit), hasMore };
}

export async function highValueSummary(): Promise<{
  open: number;
  openUnusual: number;
  reviewed: number;
  thresholds: RiskThresholds;
}> {
  const [counts] = await db
    .select({
      open: sql<number>`count(*) filter (where ${highValueFlags.status} = 'open')::int`,
      openUnusual: sql<number>`count(*) filter (where ${highValueFlags.status} = 'open' and ${highValueFlags.atTierCeiling} = false)::int`,
      reviewed: sql<number>`count(*) filter (where ${highValueFlags.status} = 'reviewed')::int`,
    })
    .from(highValueFlags);

  return {
    open: counts?.open ?? 0,
    openUnusual: counts?.openUnusual ?? 0,
    reviewed: counts?.reviewed ?? 0,
    thresholds: await effectiveRiskThresholds(db),
  };
}

export async function markHighValueReviewed(args: {
  ids: number[];
  adminId: string;
  note?: string;
}): Promise<number> {
  if (args.ids.length === 0) return 0;
  const updated = await db
    .update(highValueFlags)
    .set({
      status: "reviewed",
      reviewedBy: args.adminId,
      reviewedAt: new Date(),
      reviewNote: args.note?.slice(0, 500) ?? null,
    })
    .where(and(inArray(highValueFlags.id, args.ids), eq(highValueFlags.status, "open")))
    .returning({ id: highValueFlags.id });
  return updated.length;
}

export async function sweepHighValue(limit = 500): Promise<{ assessed: number; flagged: number }> {
  const since = rolling30dStart();
  const active = await db
    .selectDistinct({ userId: wallets.userId })
    .from(wallets)
    .innerJoin(
      sql`transactions`,
      sql`transactions.from_wallet_id = ${wallets.id} AND transactions.created_at >= ${since} AND transactions.status = 'completed'`,
    )
    .limit(limit);

  let flagged = 0;
  for (const row of active) {
    const result = await assessHighValue({ userId: row.userId });
    flagged += result.flagged.length;
  }

  if (active.length > 0) {
    console.log(`[Risk] sweep: ${active.length} account(s) assessed, ${flagged} new flag(s)`);
  }
  return { assessed: active.length, flagged };
}
