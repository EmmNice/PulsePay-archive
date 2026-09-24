import { sql, and, eq, gte, ne, desc } from "drizzle-orm";
import { transactions, users, wallets, savedBeneficiaries, fraudAlerts } from "@workspace/db";
import { db } from "./../db";
import { PLATFORM_FEE_TYPES } from "../limits";
import { BLOCK_THRESHOLD, REVIEW_THRESHOLD, THRESHOLDS } from "./thresholds.js";
import type { buildCustomerReportAlert } from "./customerReportAlert.js";

export { BLOCK_THRESHOLD, REVIEW_THRESHOLD, THRESHOLDS };

export type RuleCode =
  | "VELOCITY_COUNT"
  | "VELOCITY_AMOUNT"
  | "AMOUNT_ANOMALY"
  | "NEW_ACCOUNT_LARGE"
  | "NEW_BENEFICIARY_LARGE"
  | "FANOUT_RECIPIENTS"
  | "STRUCTURING"
  | "DORMANT_REACTIVATION"
  | "RISK_RATING_HIGH"
  | "RECENT_PIN_FAILURES"
  | "DEVICE_RECENTLY_CHANGED"
  | "NEAR_THRESHOLD_CLUSTER";

export type Decision = "ALLOW" | "REVIEW" | "BLOCK";

export interface RiskContext {
  userId: string;
  walletId: number | null;
  action: string;
  amount: number;
  counterparty: string | null;
  ipAddress: string | null;
  now: Date;

  accountAgeDays: number;
  riskRating: string;
  pinAttempts: number;
  reactivationLimitUntil: Date | null;

  recentDebitCount: number;
  recentDebitTotal: number;
  recentDistinctCounterparties: number;
  averageDebit: number;
  daysSinceLastDebit: number | null;
  isKnownCounterparty: boolean;
  nearMissRepeats: number;
}

export interface FiredRule {
  code: RuleCode;
  weight: number;
  reason: string;
  evidence: Record<string, unknown>;
}

export interface Assessment {
  decision: Decision;
  score: number;
  fired: FiredRule[];
  context: RiskContext;
}

type Rule = (c: RiskContext) => FiredRule | null;

const RULES: Rule[] = [
  (c) =>
    c.recentDebitCount > THRESHOLDS.velocityCount
      ? {
          code: "VELOCITY_COUNT",
          weight: 30,
          reason: `${c.recentDebitCount} debits in the last ${THRESHOLDS.velocityWindowMinutes} minutes`,
          evidence: { count: c.recentDebitCount, threshold: THRESHOLDS.velocityCount },
        }
      : null,

  (c) =>
    c.recentDebitTotal + c.amount > THRESHOLDS.velocityAmount
      ? {
          code: "VELOCITY_AMOUNT",
          weight: 25,
          reason: `₦${(c.recentDebitTotal + c.amount).toLocaleString("en-NG")} moved in the last ${THRESHOLDS.velocityWindowMinutes} minutes`,
          evidence: {
            windowTotal: c.recentDebitTotal,
            thisAmount: c.amount,
            threshold: THRESHOLDS.velocityAmount,
          },
        }
      : null,

  (c) => {
    if (c.averageDebit <= 0) return null;
    if (c.amount < THRESHOLDS.amountAnomalyFloor) return null;
    const multiple = c.amount / c.averageDebit;
    return multiple >= THRESHOLDS.amountAnomalyMultiple
      ? {
          code: "AMOUNT_ANOMALY",
          weight: 25,
          reason: `${multiple.toFixed(1)}× this customer's average payment of ₦${c.averageDebit.toLocaleString("en-NG")}`,
          evidence: {
            amount: c.amount,
            averageDebit: c.averageDebit,
            multiple: Number(multiple.toFixed(2)),
          },
        }
      : null;
  },

  (c) =>
    c.accountAgeDays <= THRESHOLDS.newAccountDays && c.amount >= THRESHOLDS.newAccountAmount
      ? {
          code: "NEW_ACCOUNT_LARGE",
          weight: 30,
          reason: `₦${c.amount.toLocaleString("en-NG")} from an account created ${c.accountAgeDays} day(s) ago`,
          evidence: { accountAgeDays: c.accountAgeDays, amount: c.amount },
        }
      : null,

  (c) =>
    c.counterparty && !c.isKnownCounterparty && c.amount >= THRESHOLDS.newBeneficiaryAmount
      ? {
          code: "NEW_BENEFICIARY_LARGE",
          weight: 20,
          reason: `First payment to this destination, for ₦${c.amount.toLocaleString("en-NG")}`,
          evidence: { counterparty: c.counterparty, amount: c.amount },
        }
      : null,

  (c) =>
    c.recentDistinctCounterparties >= THRESHOLDS.fanoutDistinctCounterparties
      ? {
          code: "FANOUT_RECIPIENTS",
          weight: 30,
          reason: `${c.recentDistinctCounterparties} different destinations in the last ${THRESHOLDS.velocityWindowMinutes} minutes`,
          evidence: {
            distinct: c.recentDistinctCounterparties,
            threshold: THRESHOLDS.fanoutDistinctCounterparties,
          },
        }
      : null,

  (c) =>
    c.nearMissRepeats >= THRESHOLDS.structuringRepeats
      ? {
          code: "STRUCTURING",
          weight: 35,
          reason: `${c.nearMissRepeats} payments just below a round threshold — possible structuring`,
          evidence: { repeats: c.nearMissRepeats, threshold: THRESHOLDS.structuringRepeats },
        }
      : null,

  (c) =>
    c.daysSinceLastDebit !== null &&
    c.daysSinceLastDebit >= THRESHOLDS.dormantDays &&
    c.amount >= THRESHOLDS.dormantAmount
      ? {
          code: "DORMANT_REACTIVATION",
          weight: 20,
          reason: `Dormant for ${c.daysSinceLastDebit} days, now moving ₦${c.amount.toLocaleString("en-NG")}`,
          evidence: { daysSinceLastDebit: c.daysSinceLastDebit, amount: c.amount },
        }
      : null,

  (c) =>
    c.riskRating === "HIGH"
      ? {
          code: "RISK_RATING_HIGH",
          weight: 20,
          reason: "Compliance risk rating is HIGH",
          evidence: { riskRating: c.riskRating },
        }
      : null,

  (c) =>
    c.pinAttempts >= 2
      ? {
          code: "RECENT_PIN_FAILURES",
          weight: 25,
          reason: `${c.pinAttempts} failed PIN attempts on record`,
          evidence: { pinAttempts: c.pinAttempts },
        }
      : null,

  (c) =>
    c.reactivationLimitUntil && c.reactivationLimitUntil > c.now
      ? {
          code: "DEVICE_RECENTLY_CHANGED",
          weight: 15,
          reason: "Device changed within the last 24 hours",
          evidence: { until: c.reactivationLimitUntil.toISOString() },
        }
      : null,

  (c) => {
    const r = THRESHOLDS.nearThresholdRatio;
    let nearMisses = 0;
    if (c.recentDebitCount >= Math.floor(THRESHOLDS.velocityCount * r)) nearMisses++;
    if (c.recentDebitTotal + c.amount >= THRESHOLDS.velocityAmount * r) nearMisses++;
    if (
      c.averageDebit > 0 &&
      c.amount >= THRESHOLDS.amountAnomalyFloor &&
      c.amount / c.averageDebit >= THRESHOLDS.amountAnomalyMultiple * r
    ) {
      nearMisses++;
    }
    if (c.accountAgeDays <= THRESHOLDS.newAccountDays && c.amount >= THRESHOLDS.newAccountAmount * r) {
      nearMisses++;
    }
    if (
      c.counterparty &&
      !c.isKnownCounterparty &&
      c.amount >= THRESHOLDS.newBeneficiaryAmount * r
    ) {
      nearMisses++;
    }
    if (c.recentDistinctCounterparties >= Math.floor(THRESHOLDS.fanoutDistinctCounterparties * r)) {
      nearMisses++;
    }
    return nearMisses >= THRESHOLDS.nearThresholdSignalCount
      ? {
          code: "NEAR_THRESHOLD_CLUSTER",
          weight: 30,
          reason: `${nearMisses} independent risk signals each sitting near their own threshold at once`,
          evidence: { nearMisses, threshold: THRESHOLDS.nearThresholdSignalCount },
        }
      : null;
  },
];

export function assess(context: RiskContext): Assessment {
  const fired = RULES.map((r) => r(context)).filter((r): r is FiredRule => r !== null);
  const score = Math.min(100, fired.reduce((sum, r) => sum + r.weight, 0));
  const decision: Decision =
    score >= BLOCK_THRESHOLD ? "BLOCK" : score >= REVIEW_THRESHOLD ? "REVIEW" : "ALLOW";
  return { decision, score, fired, context };
}

const DAY_MS = 24 * 60 * 60 * 1000;

function behaviouralDebits(walletId: number, since: Date) {
  return and(
    eq(transactions.fromWalletId, walletId),
    ne(transactions.type, "transfer_in"),
    sql`${transactions.type} <> ALL(${sql.raw(`ARRAY[${PLATFORM_FEE_TYPES.map((t) => `'${t}'`).join(",")}]`)})`,
    eq(transactions.status, "completed"),
    gte(transactions.createdAt, since),
  );
}

export async function gatherContext(input: {
  userId: string;
  action: string;
  amount: number;
  counterparty?: string | null;
  ipAddress?: string | null;
  now?: Date;
}): Promise<RiskContext> {
  const now = input.now ?? new Date();
  const windowStart = new Date(now.getTime() - THRESHOLDS.velocityWindowMinutes * 60 * 1000);

  const [userRow] = await db
    .select({
      createdAt: users.createdAt,
      riskRating: users.riskRating,
      pinAttempts: users.pinAttempts,
      reactivationLimitUntil: users.reactivationLimitUntil,
    })
    .from(users)
    .where(eq(users.id, input.userId));

  const [walletRow] = await db
    .select({ id: wallets.id })
    .from(wallets)
    .where(eq(wallets.userId, input.userId));

  const base: RiskContext = {
    userId: input.userId,
    walletId: walletRow?.id ?? null,
    action: input.action,
    amount: input.amount,
    counterparty: input.counterparty ?? null,
    ipAddress: input.ipAddress ?? null,
    now,
    accountAgeDays: userRow?.createdAt
      ? Math.floor((now.getTime() - new Date(userRow.createdAt).getTime()) / DAY_MS)
      : 0,
    riskRating: userRow?.riskRating ?? "LOW",
    pinAttempts: userRow?.pinAttempts ?? 0,
    reactivationLimitUntil: userRow?.reactivationLimitUntil ?? null,
    recentDebitCount: 0,
    recentDebitTotal: 0,
    recentDistinctCounterparties: 0,
    averageDebit: 0,
    daysSinceLastDebit: null,
    isKnownCounterparty: false,
    nearMissRepeats: 0,
  };

  if (!walletRow) return base;
  const walletId = walletRow.id;

  const [recent] = await db
    .select({
      count: sql<number>`count(*)::int`,
      total: sql<string>`coalesce(sum(${transactions.amount}), '0')`,
      distinctTo: sql<number>`count(distinct ${transactions.toWalletId})::int`,
    })
    .from(transactions)
    .where(behaviouralDebits(walletId, windowStart));

  const [history] = await db
    .select({
      avg: sql<string>`coalesce(avg(${transactions.amount}), '0')`,
      lastAt: sql<Date | null>`max(${transactions.createdAt})`,
    })
    .from(transactions)
    .where(behaviouralDebits(walletId, new Date(0)));

  const roundThreshold = Math.pow(10, Math.floor(Math.log10(Math.max(input.amount, 1))) + 1);
  const nearMissFloor = roundThreshold * THRESHOLDS.structuringNearMissRatio;
  const [nearMiss] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(transactions)
    .where(
      and(
        behaviouralDebits(walletId, new Date(now.getTime() - 7 * DAY_MS)),
        gte(transactions.amount, String(nearMissFloor)),
        sql`${transactions.amount} < ${String(roundThreshold)}`,
      ),
    );

  let isKnownCounterparty = false;
  if (input.counterparty) {
    const [known] = await db
      .select({ id: savedBeneficiaries.id })
      .from(savedBeneficiaries)
      .where(
        and(
          eq(savedBeneficiaries.userId, input.userId),
          eq(savedBeneficiaries.accountNumber, input.counterparty),
        ),
      );
    isKnownCounterparty = !!known;
  }

  const lastAt = history?.lastAt ? new Date(history.lastAt) : null;

  return {
    ...base,
    recentDebitCount: recent?.count ?? 0,
    recentDebitTotal: parseFloat(recent?.total ?? "0") || 0,
    recentDistinctCounterparties: recent?.distinctTo ?? 0,
    averageDebit: parseFloat(history?.avg ?? "0") || 0,
    daysSinceLastDebit: lastAt ? Math.floor((now.getTime() - lastAt.getTime()) / DAY_MS) : null,
    isKnownCounterparty,
    nearMissRepeats: nearMiss?.count ?? 0,
  };
}

export async function recordCustomerReportAlert(
  values: ReturnType<typeof buildCustomerReportAlert>,
): Promise<number | null> {
  try {
    const [row] = await db.insert(fraudAlerts).values(values).returning({ id: fraudAlerts.id });
    return row?.id ?? null;
  } catch (e: any) {
    console.error("[Fraud] Failed to record customer-report alert:", e?.message);
    return null;
  }
}

export async function recordAlert(a: Assessment): Promise<number | null> {
  if (a.decision === "ALLOW") return null;
  try {
    const [row] = await db
      .insert(fraudAlerts)
      .values({
        userId: a.context.userId,
        walletId: a.context.walletId,
        action: a.context.action,
        amount: a.context.amount.toFixed(2),
        counterparty: a.context.counterparty,
        ruleCodes: JSON.stringify(a.fired.map((r) => r.code)),
        score: a.score,
        decision: a.decision,
        signals: JSON.stringify({
          rules: a.fired.map((r) => ({ code: r.code, weight: r.weight, reason: r.reason, evidence: r.evidence })),
          context: {
            accountAgeDays: a.context.accountAgeDays,
            riskRating: a.context.riskRating,
            recentDebitCount: a.context.recentDebitCount,
            recentDebitTotal: a.context.recentDebitTotal,
            recentDistinctCounterparties: a.context.recentDistinctCounterparties,
            averageDebit: a.context.averageDebit,
            daysSinceLastDebit: a.context.daysSinceLastDebit,
            isKnownCounterparty: a.context.isKnownCounterparty,
            nearMissRepeats: a.context.nearMissRepeats,
            pinAttempts: a.context.pinAttempts,
          },
        }),
        ipAddress: a.context.ipAddress,
      })
      .returning({ id: fraudAlerts.id });
    return row?.id ?? null;
  } catch (e: any) {
    console.error("[Fraud] Failed to record alert:", e?.message);
    return null;
  }
}
