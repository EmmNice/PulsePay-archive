import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "../db.js";
import { cardMerchants, cardTransactions } from "@workspace/db";

export interface RecurringMerchantSummary {
  merchantKey: string;
  label: string;
  logoUrl: string | null;
  cardId: string | null;
  currency: string;
  lastAmount: string;
  lastChargedAt: string | null;
  chargeCount: number;
  reason: string | null;
}

export async function listRecurringMerchants(userId: string): Promise<RecurringMerchantSummary[]> {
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
        sql`${cardTransactions.reversedAt} is null`,
      ),
    )
    .orderBy(desc(cardTransactions.createdAt));

  const newestPerMerchant = rows.filter((r) => Number(r.rn) === 1);

  return newestPerMerchant.map((r) => ({
    merchantKey: r.merchantKey ?? "",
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
