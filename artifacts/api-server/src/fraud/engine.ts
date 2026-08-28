/**
 * Transaction fraud / risk engine.
 *
 * Before this existed, the only risk control in PulsePay was
 * `users.riskRating`, which was set by exactly one thing — three failed identity
 * verifications — and read by exactly one thing: `enforceComplianceLimits`, which
 * blocked `BLOCKED` users and FAILED OPEN on error. Nothing anywhere looked at
 * what a customer was actually doing with their money. There was no velocity
 * check, no amount-anomaly check, no new-beneficiary check, and no record of a
 * suspicious payment having been allowed.
 *
 * ## Design
 *
 * Rules are pure functions over a `RiskContext` that is gathered in one pass.
 * Each returns evidence or null. The score is the sum of the weights of the rules
 * that fired, capped at 100, and the decision is a threshold over that score.
 *
 * Two properties this shape buys:
 *
 * - **Every alert carries its evidence.** An alert that records only "score 65"
 *   is an unfalsifiable accusation: a reviewer cannot tell a genuine pattern from
 *   a threshold set too low, and cannot tune the rule that misfired. Each rule
 *   returns the numbers it saw.
 * - **The rules are testable without a database.** Gathering is separated from
 *   deciding, so the thresholds can be exercised directly.
 *
 * ## Deliberately independent of KYC tier
 *
 * The business tier is specified as having unlimited balance and spend. Unlimited
 * must not mean unmonitored, so nothing in this module consults tier limits. A
 * business account moving ₦50m is within its limits and may still be structuring.
 *
 * ## Where it runs, and what that does and does not guarantee
 *
 * `enforceFraudControls` runs as route middleware before the debit. It is the
 * enforcement point for BLOCK. Unlike the balance/limit checks it is NOT
 * re-evaluated inside the money transaction, because its signals are historical
 * rather than a running total, and holding a lock across several aggregate
 * queries would serialise every payment in the system.
 *
 * The consequence, stated plainly: two simultaneous payments are assessed against
 * the same history, so both can pass a velocity rule that a sequential pair would
 * have caught. What closes the loop is that a BLOCK decision persists
 * `riskRating`, so the next attempt is refused outright. This is a monitoring and
 * containment control, not a mutex.
 */

import { sql, and, eq, gte, ne, desc } from "drizzle-orm";
import { transactions, users, wallets, savedBeneficiaries, fraudAlerts } from "@workspace/db";
import { db } from "./../db";
import { PLATFORM_FEE_TYPES } from "../limits";

// ── Tunables ────────────────────────────────────────────────────────────────

/** Score at or above which a payment is refused outright. */
export const BLOCK_THRESHOLD = 70;
/** Score at or above which a payment proceeds but an alert is raised. */
export const REVIEW_THRESHOLD = 40;

export const THRESHOLDS = {
  /** Debits in this window feed the velocity rules. */
  velocityWindowMinutes: 30,
  /** More than this many debits in the window is abnormal. */
  velocityCount: 5,
  /** More than this much value in the window is abnormal. */
  velocityAmount: 200_000,
  /** A payment this many times the customer's own average is abnormal. */
  amountAnomalyMultiple: 10,
  /** Below this, "10x your average" is noise rather than signal. */
  amountAnomalyFloor: 20_000,
  /** An account younger than this moving a large sum is abnormal. */
  newAccountDays: 3,
  newAccountAmount: 100_000,
  /** A first-ever payment to a destination, this large, is abnormal. */
  newBeneficiaryAmount: 100_000,
  /** Paying this many distinct destinations in the window suggests fan-out. */
  fanoutDistinctCounterparties: 4,
  /** Silent for this long, then suddenly large. */
  dormantDays: 60,
  dormantAmount: 100_000,
  /** Repeated payments within this fraction below a round threshold. */
  structuringNearMissRatio: 0.9,
  structuringRepeats: 3,
  /**
   * How close to a threshold counts as "hugging the line" for the near-miss
   * clustering rule below. 0.85 means within the top 15% of the gate.
   */
  nearThresholdRatio: 0.85,
  /** This many simultaneous near-misses is itself a signal. */
  nearThresholdSignalCount: 3,
} as const;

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

/** Everything the rules need, gathered once. */
export interface RiskContext {
  userId: string;
  walletId: number | null;
  action: string;
  amount: number;
  /** Masked destination identifier, or null for non-transfer actions. */
  counterparty: string | null;
  ipAddress: string | null;
  now: Date;

  accountAgeDays: number;
  riskRating: string;
  pinAttempts: number;
  reactivationLimitUntil: Date | null;

  /** Debits in the velocity window. */
  recentDebitCount: number;
  recentDebitTotal: number;
  recentDistinctCounterparties: number;
  /** Mean completed debit, excluding platform fees. 0 when there is no history. */
  averageDebit: number;
  /** Days since the last completed debit. null when there has never been one. */
  daysSinceLastDebit: number | null;
  /** Has the customer paid this destination before? */
  isKnownCounterparty: boolean;
  /** Recent debits at a similar just-under-threshold amount. */
  nearMissRepeats: number;
}

export interface FiredRule {
  code: RuleCode;
  weight: number;
  /** Plain-language reason, safe to show an admin. */
  reason: string;
  /** The numbers the rule saw. */
  evidence: Record<string, unknown>;
}

export interface Assessment {
  decision: Decision;
  score: number;
  fired: FiredRule[];
  context: RiskContext;
}

// ── Rules ───────────────────────────────────────────────────────────────────

type Rule = (c: RiskContext) => FiredRule | null;

const RULES: Rule[] = [
  // Many payments in a few minutes is the classic signature of an account being
  // emptied by someone who is not its owner.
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

  // A payment far larger than anything this customer has ever made. Floored so a
  // customer whose history is three ₦200 airtime top-ups is not flagged for a
  // ₦5,000 transfer.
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

  // A days-old account moving six figures has no track record to justify it.
  (c) =>
    c.accountAgeDays <= THRESHOLDS.newAccountDays && c.amount >= THRESHOLDS.newAccountAmount
      ? {
          code: "NEW_ACCOUNT_LARGE",
          weight: 30,
          reason: `₦${c.amount.toLocaleString("en-NG")} from an account created ${c.accountAgeDays} day(s) ago`,
          evidence: { accountAgeDays: c.accountAgeDays, amount: c.amount },
        }
      : null,

  // First payment to this destination, and it is large. Typical of a takeover or
  // of a customer being socially engineered.
  (c) =>
    c.counterparty && !c.isKnownCounterparty && c.amount >= THRESHOLDS.newBeneficiaryAmount
      ? {
          code: "NEW_BENEFICIARY_LARGE",
          weight: 20,
          reason: `First payment to this destination, for ₦${c.amount.toLocaleString("en-NG")}`,
          evidence: { counterparty: c.counterparty, amount: c.amount },
        }
      : null,

  // Paying many different destinations in minutes: layering, or a mule account
  // distributing an inbound fraud payment.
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

  // Repeated payments sized just below a threshold is deliberate avoidance, and
  // is reportable under NFIU rules regardless of whether each payment is allowed.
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

  // Compliance has already flagged this customer. Not decisive alone, but it
  // should push a borderline payment over the line.
  (c) =>
    c.riskRating === "HIGH"
      ? {
          code: "RISK_RATING_HIGH",
          weight: 20,
          reason: "Compliance risk rating is HIGH",
          evidence: { riskRating: c.riskRating },
        }
      : null,

  // Someone guessing the PIN and then succeeding is the shape of a takeover.
  (c) =>
    c.pinAttempts >= 2
      ? {
          code: "RECENT_PIN_FAILURES",
          weight: 25,
          reason: `${c.pinAttempts} failed PIN attempts on record`,
          evidence: { pinAttempts: c.pinAttempts },
        }
      : null,

  // The CBN device-change window already caps the amount; a large payment from a
  // just-changed device is still worth recording.
  (c) =>
    c.reactivationLimitUntil && c.reactivationLimitUntil > c.now
      ? {
          code: "DEVICE_RECENTLY_CHANGED",
          weight: 15,
          reason: "Device changed within the last 24 hours",
          evidence: { until: c.reactivationLimitUntil.toISOString() },
        }
      : null,

  /*
   * Every rule above this line is a hard gate: nothing is scored until a value
   * crosses its own line, and nothing is scored for HOW CLOSE it came. That is
   * correct for each rule in isolation — "4 debits in 30 minutes" is ordinary,
   * and a rule that scored it partially would flag most customers most days.
   *
   * The gap it leaves: a payment that sits at, say, 90% of every gate at once —
   * 4 debits (velocity floor 5), ₦199,999 in the window (floor ₦200,000), to a
   * brand-new destination for ₦99,999 (floor ₦100,000), from a 2-day-old account
   * (floor 3 days) — passes every single rule and scores exactly 0, despite being
   * maximally suspicious on every axis simultaneously. That is not a hole in any
   * one rule; it is a consequence of scoring each one independently, and it is
   * the shape of deliberate evasion by someone who has learned, or guessed,
   * where the lines are.
   *
   * This rule does not lower any existing threshold — doing that would raise the
   * false-positive rate for ordinary customers, which is the opposite of what a
   * containment control is for. It adds one more signal: how many of the
   * independent gates above were hugging their own line at once. Three or more,
   * simultaneously, is itself the signal — a customer who is not evading
   * anything has no reason for their velocity, their amount and their
   * beneficiary history to all sit at 90% of a limit on the same request.
   */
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

/** Score and decide. Pure — no I/O, so thresholds are directly testable. */
export function assess(context: RiskContext): Assessment {
  const fired = RULES.map((r) => r(context)).filter((r): r is FiredRule => r !== null);
  const score = Math.min(100, fired.reduce((sum, r) => sum + r.weight, 0));
  const decision: Decision =
    score >= BLOCK_THRESHOLD ? "BLOCK" : score >= REVIEW_THRESHOLD ? "REVIEW" : "ALLOW";
  return { decision, score, fired, context };
}

// ── Gathering ───────────────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Debits that represent customer behaviour.
 *
 * Excludes the `transfer_in` leg (both legs of an internal transfer carry
 * `fromWalletId = sender`, so including it double-counts every P2P payment) and
 * excludes platform fees, which are our charges rather than the customer's
 * choices and would otherwise inflate every velocity count.
 */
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

  // Lifetime average and last activity, from the same behavioural scope.
  const [history] = await db
    .select({
      avg: sql<string>`coalesce(avg(${transactions.amount}), '0')`,
      lastAt: sql<Date | null>`max(${transactions.createdAt})`,
    })
    .from(transactions)
    .where(behaviouralDebits(walletId, new Date(0)));

  // Structuring: recent payments clustered just below a round threshold. Compared
  // against this payment's own magnitude so it works at any scale.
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

// ── Recording ───────────────────────────────────────────────────────────────

/**
 * Persist an alert. Only REVIEW and BLOCK are recorded: writing a row for every
 * allowed payment would bury the ones that matter and make the table a second,
 * redundant copy of the ledger.
 *
 * Never throws. A telemetry failure must not stop a payment the engine allowed,
 * nor mask a block it decided on.
 */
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
