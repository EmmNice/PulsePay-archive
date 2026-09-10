/**
 * High-value transaction monitoring.
 * ─────────────────────────────────────────────────────────────────────────────
 * Watches five windows and raises a reviewable flag when one is crossed:
 *
 *   naira_single    one debit
 *   naira_daily     rolling 24 hours
 *   naira_monthly   rolling 30 days
 *   usd_single      one card debit
 *   usd_monthly     rolling 30 days of card spend
 *
 * ── WHAT THIS IS NOT ─────────────────────────────────────────────────────────
 *
 * Not the fraud engine. `fraud/engine.ts` scores a payment against behavioural rules and
 * can BLOCK it. This never blocks anything and never scores: crossing ₦100,000 is not
 * suspicious, it is large. The whole output is "somebody should have looked at this", which
 * is why the flag carries a mutable review state and the fraud alert does not.
 *
 * That distinction is also why this runs AFTER the money has moved rather than as a
 * middleware. A monitoring threshold that delayed a lawful payment would be a worse product
 * for no compliance benefit, and it must never be able to fail one.
 *
 * ── REUSING dailySpendScope ──────────────────────────────────────────────────
 *
 * The naira windows go through `measureVelocity`, which already takes an arbitrary `since`
 * and already applies `dailySpendScope` — the predicate that excludes our own platform fees,
 * excludes vault deposits, and counts an internal P2P transfer once against the sender
 * rather than twice. Writing a fresh SUM here would have re-derived all three of those
 * exclusions, and gone wrong on the P2P double-entry exactly as the original spend query
 * did.
 */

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

/** Start of the rolling 30-day window. Named, because `30 * 864e5` inline is unreadable. */
export function rolling30dStart(now: Date = new Date()): Date {
  return new Date(now.getTime() - ROLLING_30D_MS);
}

/**
 * Total USD card spend in a window.
 *
 * `type = 'DEBIT' AND status = 'SUCCESS'` only. A declined authorisation moved no money, a
 * CREDIT is a funding or a refund, and a REVERSAL returns money — counting any of them
 * would inflate the figure an officer is asked to judge.
 *
 * `FEE` rows are deliberately excluded: card issuance, maintenance and decline fees are our
 * own charges, and including them would mean PulsePay's pricing pushed customers over a
 * threshold about their own spending. Same reasoning as `PLATFORM_FEE_TYPES` in limits.ts.
 */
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
  /** True when `observed` is still inside the customer's own tier allowance. */
  atTierCeiling: boolean;
}

/**
 * Decide which thresholds a set of measurements crosses. Pure.
 *
 * `>=` rather than `>`: a threshold of ₦100,000 means "₦100,000 is high value". Using `>`
 * would make the configured number the largest amount that is NOT flagged, which is not what
 * anybody reads it as, and would make a threshold set exactly at a tier limit silently never
 * fire.
 */
export function evaluateHighValue(input: {
  thresholds: RiskThresholds;
  tier: number | null | undefined;
  accountType?: string | null;
  /*
   * The Premium VIP (Ultimate) grant, so `tierAllowance` — the figure that decides whether a large
   * payment is WITHIN the customer's entitlement (`atTierCeiling`) — reflects the ₦5m grant rather
   * than the ₦2m Tier 3 default. Without it, every large payment by a granted Ultimate customer was
   * measured against a ceiling they no longer have, so their normal spending flagged as "beyond
   * allowance". Optional so existing callers are unaffected.
   */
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
      /*
       * Within their own allowance, so this is a customer using what they are entitled to.
       * Recorded rather than suppressed: compliance asked to be told, and suppressing it here
       * would quietly override their policy. It is the column that lets them separate
       * "large" from "unusual" once the queue fills up.
       *
       * Null allowance (USD cards have no tier limit) means the question does not apply, and
       * false is the honest answer — not "at ceiling".
       */
      atTierCeiling: tierAllowance !== null && observed <= tierAllowance,
    });
  };

  consider("naira_single", "NGN", input.singleNgn, thresholds.nairaSingleTxn, limits.perTransaction);
  consider("naira_daily", "NGN", input.dailyNgn, thresholds.nairaDailyCum, limits.daily);
  /*
   * The 30-day window is compared against the DAILY allowance, which is the only per-window
   * figure the tier table has. A customer inside their daily limit every day for a month can
   * lawfully accumulate 30× it, so `atTierCeiling` here means "no single day was unusual" —
   * weaker than for the other windows, and still the useful signal.
   */
  consider("naira_monthly", "NGN", input.monthlyNgn, thresholds.nairaMonthlyCum, limits.daily);
  // USD cards carry no tier allowance, so there is no ceiling to be at.
  consider("usd_single", "USD", input.singleUsd, thresholds.usdSingleTxn, null);
  consider("usd_monthly", "USD", input.monthlyUsd, thresholds.usdMonthlyCum, null);

  return breaches;
}

/**
 * Record a breach, and alert on the first one only.
 *
 * The partial unique index on `(user_id, trigger) WHERE status = 'open'` is what stops a
 * crossed cumulative threshold re-firing on every subsequent payment — a customer ₦10 over
 * their 30-day figure would otherwise generate a flag and an email per transaction for the
 * rest of the month. `onConflictDoNothing` turns that into a no-op rather than an error.
 *
 * Returns the ids actually created, so the caller can tell "raised" from "already open".
 * Never throws: this is monitoring, and it runs beside money movements that must not fail
 * because a flag could not be written.
 */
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

/**
 * Measure one customer and raise any flags. Never throws.
 *
 * `singleNgn` / `singleUsd` are supplied by a caller that has just moved a specific amount;
 * the sweep omits them and only evaluates the cumulative windows.
 */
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
        // The grant, so a granted Ultimate customer's own allowance is measured at ₦5m, not ₦2m.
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
      // measureVelocity already applies dailySpendScope, so platform fees, vault deposits
      // and the P2P double-entry are all handled.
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

    /*
     * Email only the breaches that produced a NEW flag.
     *
     * `flagged` is what the unique index actually accepted, so a cumulative threshold that
     * was already open sends nothing. Emailing on every assessment would mail the customer
     * once per payment for the rest of the month.
     */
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

/**
 * Tell the customer, using the template that has sat unwired since it was written.
 *
 * `largeTxAlertEmailHtml` was listed in the template-wiring audit as deliberately unwired,
 * with the reason "no large-transaction threshold setting exists to trigger it". That is now
 * false — the thresholds exist and are configurable — so the audit entry is deleted alongside
 * this.
 *
 * Sent to the CUSTOMER, not to compliance. The point is the security question the template
 * asks: a large debit the customer did not authorise is one only they can recognise, and the
 * queue an officer reviews is the admin tab rather than an inbox.
 */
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

  // The largest breach, so one email describes the most significant thing that happened
  // rather than three describing overlapping windows of the same spending.
  const worst = naira.reduce((a, b) => (b.observed > a.observed ? b : a));
  const [wallet] = await db
    .select({ balance: wallets.balance })
    .from(wallets)
    .where(eq(wallets.userId, userId));

  await queueEmail({
    /*
     * Keyed on the trigger and the DAY, not on the amount.
     *
     * A cumulative figure changes with every payment, so an amount-based key would send a
     * fresh email per transaction. The open-flag unique index is the primary guard; this is a
     * second one for the case where a flag is reviewed and closed and immediately re-raised.
     */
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

// ── The admin queue ──────────────────────────────────────────────────────────

export interface FlagListOptions {
  status?: "open" | "reviewed" | "all";
  /** Only flags where the customer exceeded their own tier allowance. */
  unusualOnly?: boolean;
  limit?: number;
  offset?: number;
}

/** Flags for the Risk & High Spenders tab, newest first. */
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

  // limit+1 fetched so "is there another page" needs no second COUNT over a table that
  // only grows. Same reasoning as the security-events endpoint's capped total.
  const hasMore = rows.length > limit;
  return { flags: rows.slice(0, limit), hasMore };
}

/** Counts for the tab's header and the sidebar badge. */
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

/**
 * Mark flags reviewed.
 *
 * A conditional UPDATE on `status = 'open'`, so re-reviewing is a no-op rather than an
 * overwrite of who looked first — the same reasoning as the security-event acknowledge
 * endpoint. Closing the flag also frees the partial unique index, which is what allows a new
 * flag to be raised if the behaviour continues; that second flag is the interesting one,
 * because it means it carried on after somebody looked.
 */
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

/**
 * Sweep every customer with recent activity and refresh the cumulative flags.
 *
 * Necessary because the cumulative windows are not only crossed by making a payment — they
 * are also crossed by TIME, when a threshold is lowered by compliance. Nothing would
 * re-evaluate an existing customer against a new, stricter number without this.
 *
 * Scoped to wallets with activity in the window rather than all users, because evaluating
 * every dormant account nightly to learn its 30-day spend is zero would cost two queries per
 * user for no information.
 */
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
