/**
 * A customer's recurring card merchants, grouped from their card transactions.
 *
 * ## Why this is derived rather than a table
 *
 * A `card_subscriptions` table would need an enqueue path, a reconciliation against the
 * charges it claims to describe, and an answer for when the two disagree. But we do not
 * control these subscriptions — Netflix does. There is no mandate to store, no next-payment
 * date we are told, and nothing for us to schedule. All we have is evidence: charges that
 * already happened. So the honest shape is a query over that evidence, which cannot drift
 * out of step with it.
 *
 * ## What "pause" can and cannot mean here
 *
 * Nothing in this module can stop Netflix charging a card. The only lever PulsePay actually
 * has is the card itself — freezing it, or terminating it. So the list exists to let a
 * customer SEE what is recurring and act on the card; it must not offer a "cancel
 * subscription" button it cannot honour. Naming that limit is the difference between a
 * useful tracker and a button that silently does nothing.
 */
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "../db.js";
import { cardMerchants, cardTransactions } from "@workspace/db";

export interface RecurringMerchantSummary {
  /** The normalised merchant key — stable across acquirers and descriptors. */
  merchantKey: string;
  /** The cleaned display name from the brand catalogue, falling back to the descriptor. */
  label: string;
  /** Brand logo, when the resolver has found one. */
  logoUrl: string | null;
  /** The card this merchant charges. Lets the customer act on the right one. */
  cardId: string | null;
  currency: string;
  /** The most recent charge amount, as a string to preserve the stored precision. */
  lastAmount: string;
  lastChargedAt: string | null;
  /** How many recurring charges we have seen at this merchant. */
  chargeCount: number;
  /** Which signal identified this as recurring, for support. */
  reason: string | null;
}

/**
 * Group a customer's recurring charges by merchant.
 *
 * Ordered by most recent charge, because the question this answers is "what is coming out
 * of my card?" and the answer decays in usefulness with age.
 *
 * `DISTINCT ON` rather than a GROUP BY with aggregates over the amount: the useful figure is
 * the LATEST charge, not a sum or an average. A subscription whose price rose from ₦2,900 to
 * ₦4,400 should read ₦4,400 — an average of the two is a number the customer has never been
 * charged and will never be charged.
 */
export async function listRecurringMerchants(userId: string): Promise<RecurringMerchantSummary[]> {
  /*
   * One row per merchant, carrying the newest charge, plus a count of all of them.
   *
   * The count is a window function rather than a second query so the two cannot disagree
   * about which rows were considered.
   */
  const rows = await db
    .select({
      merchantKey: cardTransactions.merchantKey,
      merchantName: cardTransactions.merchantName,
      cardId: cardTransactions.cardId,
      currency: cardTransactions.currency,
      amount: cardTransactions.amount,
      createdAt: cardTransactions.createdAt,
      reason: cardTransactions.recurringReason,
      chargeCount: sql<number>`count(*) over (partition by ${cardTransactions.merchantKey})`,
      rn: sql<number>`row_number() over (partition by ${cardTransactions.merchantKey} order by ${cardTransactions.createdAt} desc)`,
      label: cardMerchants.label,
      logoUrl: cardMerchants.logoUrl,
    })
    .from(cardTransactions)
    .leftJoin(cardMerchants, eq(cardMerchants.merchantKey, cardTransactions.merchantKey))
    .where(
      and(
        eq(cardTransactions.userId, userId),
        eq(cardTransactions.isRecurring, true),
        /*
         * Reversed charges are excluded. A refunded subscription charge is not evidence of
         * an active subscription, and listing it would tell the customer they are paying for
         * something they were given their money back for.
         */
        sql`${cardTransactions.reversedAt} is null`,
      ),
    )
    .orderBy(desc(cardTransactions.createdAt));

  const newestPerMerchant = rows.filter((r) => Number(r.rn) === 1);

  return newestPerMerchant.map((r) => ({
    merchantKey: r.merchantKey ?? "",
    // The catalogue's cleaned label first; the raw descriptor is the fallback because it is
    // at least recognisable, and "Unknown merchant" is not.
    label: r.label ?? r.merchantName ?? "Card subscription",
    logoUrl: r.logoUrl ?? null,
    cardId: r.cardId ?? null,
    currency: r.currency ?? "NGN",
    lastAmount: String(r.amount ?? "0"),
    lastChargedAt: r.createdAt ? new Date(r.createdAt as unknown as string).toISOString() : null,
    chargeCount: Number(r.chargeCount ?? 1),
    reason: r.reason ?? null,
  }));
}
