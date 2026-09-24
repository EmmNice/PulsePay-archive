import { and, desc, eq } from "drizzle-orm";
import { db } from "../db.js";
import { fundingCards, FUNDING_CARD_FORGOTTEN } from "@workspace/db";
import { decryptPii, encryptPii } from "../kyc.js";
import { isExpired, tokenFingerprint } from "./fundingCardPolicy.js";

export interface FundingCardView {
  id: number;
  last4: string | null;
  brand: string | null;
  issuer: string | null;
  expMonth: string | null;
  expYear: string | null;
  isActive: boolean;
  deactivatedReason: string | null;
  lastUsedAt: string | null;
  expired: boolean;
}

function toView(row: typeof fundingCards.$inferSelect): FundingCardView {
  return {
    id: row.id,
    last4: row.last4 ?? null,
    brand: row.brand ?? null,
    issuer: row.issuer ?? null,
    expMonth: row.expMonth ?? null,
    expYear: row.expYear ?? null,
    isActive: row.isActive,
    deactivatedReason: row.deactivatedReason ?? null,
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    expired: isExpired(row.expMonth, row.expYear),
  };
}

export async function rememberFundingCard(input: {
  userId: string;
  token: string;
  last4?: string | null;
  brand?: string | null;
  issuer?: string | null;
  expMonth?: string | null;
  expYear?: string | null;
  sourceReference?: string | null;
  provider?: string;
}): Promise<{ saved: boolean; id?: number; reason?: string }> {
  const token = String(input.token ?? "").trim();
  if (!token) return { saved: false, reason: "no_token" };
  if (!input.userId) return { saved: false, reason: "no_user" };

  try {
    const digest = tokenFingerprint(token);
    const now = new Date();

    const tokenEncrypted = encryptPii(token);

    const [row] = await db
      .insert(fundingCards)
      .values({
        userId: input.userId,
        provider: input.provider ?? "flutterwave",
        tokenEncrypted,
        tokenFingerprint: digest,
        last4: input.last4 ?? null,
        brand: input.brand ?? null,
        issuer: input.issuer ?? null,
        expMonth: input.expMonth ?? null,
        expYear: input.expYear ?? null,
        sourceReference: input.sourceReference ?? null,
        lastUsedAt: now,
      })
      .onConflictDoUpdate({
        target: [fundingCards.userId, fundingCards.tokenFingerprint],
        set: {
          tokenEncrypted,
          last4: input.last4 ?? null,
          brand: input.brand ?? null,
          issuer: input.issuer ?? null,
          expMonth: input.expMonth ?? null,
          expYear: input.expYear ?? null,
          isActive: true,
          deactivatedReason: null,
          lastUsedAt: now,
          updatedAt: now,
        },
      })
      .returning({ id: fundingCards.id });

    return { saved: true, id: row?.id };
  } catch (err) {
    console.error(
      "[FundingCards] could not save a card token:",
      err instanceof Error ? err.message : "unknown error",
    );
    return { saved: false, reason: "storage_error" };
  }
}

export async function listFundingCards(userId: string): Promise<FundingCardView[]> {
  const rows = await db
    .select()
    .from(fundingCards)
    .where(eq(fundingCards.userId, userId))
    .orderBy(desc(fundingCards.lastUsedAt), desc(fundingCards.id));
  return rows.map(toView);
}

export async function loadChargeableToken(
  userId: string,
  cardId: number,
): Promise<{ token: string; last4: string | null } | null> {
  const [row] = await db
    .select()
    .from(fundingCards)
    .where(and(eq(fundingCards.id, cardId), eq(fundingCards.userId, userId)))
    .limit(1);

  if (!row || !row.isActive) return null;
  if (isExpired(row.expMonth, row.expYear)) return null;

  try {
    return { token: decryptPii(row.tokenEncrypted), last4: row.last4 ?? null };
  } catch (err) {
    console.error(
      "[FundingCards] stored token could not be decrypted:",
      err instanceof Error ? err.message : "unknown error",
    );
    return null;
  }
}

export async function touchFundingCard(userId: string, cardId: number): Promise<void> {
  try {
    await db
      .update(fundingCards)
      .set({ lastUsedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(fundingCards.id, cardId), eq(fundingCards.userId, userId)));
  } catch {
  }
}

export async function deactivateFundingCard(
  userId: string,
  cardId: number,
  reason: string,
): Promise<void> {
  await db
    .update(fundingCards)
    .set({ isActive: false, deactivatedReason: reason, updatedAt: new Date() })
    .where(and(eq(fundingCards.id, cardId), eq(fundingCards.userId, userId)));
}

export async function forgetFundingCard(userId: string, cardId: number): Promise<boolean> {
  const removed = await db
    .delete(fundingCards)
    .where(and(eq(fundingCards.id, cardId), eq(fundingCards.userId, userId)))
    .returning({ id: fundingCards.id });
  return removed.length > 0;
}

export { FUNDING_CARD_FORGOTTEN };
export { isExpired, tokenFingerprint } from "./fundingCardPolicy.js";
