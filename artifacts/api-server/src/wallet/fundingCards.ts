/**
 * Saved funding cards — the only module that touches a stored charge token.
 *
 * ## The rule this module exists to enforce
 *
 * A gateway `authorization.token` can debit the customer without the card being present.
 * That makes it a bearer credential, not metadata. Three properties have to hold
 * everywhere, and they only hold if exactly one module can read or write the column:
 *
 *   1. It is encrypted at rest (AES-256-GCM, `KYC_ENCRYPTION_KEY`, same scheme as the
 *      virtual-card PANs — see `migrate_card_pci.ts` for why that key never lives in the
 *      database).
 *   2. It never leaves the server. `listFundingCards` returns a display shape with no
 *      token field, so a route cannot leak one by forgetting to strip it — it never has
 *      it to begin with.
 *   3. It is never logged. Nothing here interpolates the token into a string.
 *
 * ## Why saving is best-effort and never fails the funding
 *
 * The money has already moved by the time we get here. A customer who funded ₦20,000
 * successfully must not see an error, and must certainly not see a retry prompt, because
 * we could not file a convenience token. Every entry point swallows its own failures and
 * reports them through the return value instead of throwing.
 */
import { and, desc, eq } from "drizzle-orm";
import { db } from "../db.js";
import { fundingCards, FUNDING_CARD_FORGOTTEN } from "@workspace/db";
import { decryptPii, encryptPii } from "../kyc.js";
import { isExpired, tokenFingerprint } from "./fundingCardPolicy.js";

/** What a client is allowed to see. Note the absence of a token field. */
export interface FundingCardView {
  id: number;
  last4: string | null;
  brand: string | null;
  issuer: string | null;
  expMonth: string | null;
  expYear: string | null;
  isActive: boolean;
  /** Set when the card can no longer be charged, so the UI can say why. */
  deactivatedReason: string | null;
  lastUsedAt: string | null;
  /** True when the expiry the provider gave us is in the past. */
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

/**
 * File the token from a settled card charge, or update the row if this card is known.
 *
 * Idempotent on `(userId, fingerprint)`: funding four times with the same card leaves one
 * row with a refreshed `lastUsedAt`, not four entries in the customer's picker. That
 * matters because BOTH credit paths — the verify route and the browser callback — run for
 * a single funding, and either may arrive first.
 *
 * Never throws. Returns what happened so the caller can decide whether to tell the
 * customer their card was saved, without the outcome being able to affect the credit.
 */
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

    /*
     * Encrypting inside the try, deliberately. `encryptPii` throws when
     * KYC_ENCRYPTION_KEY is absent or malformed — the fail-closed behaviour the PCI
     * migration depends on. Here that must degrade to "card not saved", never to a failed
     * funding, so it is caught with everything else.
     */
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
          // Re-encrypt: the token is the same, but a fresh charge may carry better
          // metadata than the one that first created the row.
          tokenEncrypted,
          last4: input.last4 ?? null,
          brand: input.brand ?? null,
          issuer: input.issuer ?? null,
          expMonth: input.expMonth ?? null,
          expYear: input.expYear ?? null,
          // A card that just worked is chargeable again, whatever we thought before.
          isActive: true,
          deactivatedReason: null,
          lastUsedAt: now,
          updatedAt: now,
        },
      })
      .returning({ id: fundingCards.id });

    return { saved: true, id: row?.id };
  } catch (err) {
    // No token in the log line — only the shape of the failure.
    console.error(
      "[FundingCards] could not save a card token:",
      err instanceof Error ? err.message : "unknown error",
    );
    return { saved: false, reason: "storage_error" };
  }
}

/** This customer's saved cards, most recently used first. Token-free by construction. */
export async function listFundingCards(userId: string): Promise<FundingCardView[]> {
  const rows = await db
    .select()
    .from(fundingCards)
    .where(eq(fundingCards.userId, userId))
    .orderBy(desc(fundingCards.lastUsedAt), desc(fundingCards.id));
  return rows.map(toView);
}

/**
 * Decrypt one card's token for a charge.
 *
 * Ownership is part of the WHERE clause, not a check the caller is trusted to perform
 * first — a route that forgets an IDOR guard still cannot reach another customer's card.
 * Returns null for a missing, foreign, inactive or expired card, so every one of those
 * fails the same closed way.
 */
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
  // Do not spend a provider call on a card we can already see is out of date.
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

/** Note that a token was just charged, for picker ordering. Best-effort. */
export async function touchFundingCard(userId: string, cardId: number): Promise<void> {
  try {
    await db
      .update(fundingCards)
      .set({ lastUsedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(fundingCards.id, cardId), eq(fundingCards.userId, userId)));
  } catch {
    // Ordering is cosmetic; never let it affect a funding that already succeeded.
  }
}

/**
 * Stop offering a card, keeping the row.
 *
 * Used when the provider refuses a tokenized charge for a reason that will not improve.
 * The row stays so the customer sees "this card no longer works" rather than a card
 * silently disappearing, and so the dead token is never retried.
 */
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

/**
 * Forget a card at the customer's request — a real delete.
 *
 * Deliberately not a soft delete. "Remove my card" has to mean the credential is gone, and
 * a `forgotten` flag on a row that still holds a chargeable token does not mean that.
 * Returns whether a row was removed so the route can 404 honestly.
 */
export async function forgetFundingCard(userId: string, cardId: number): Promise<boolean> {
  const removed = await db
    .delete(fundingCards)
    .where(and(eq(fundingCards.id, cardId), eq(fundingCards.userId, userId)))
    .returning({ id: fundingCards.id });
  return removed.length > 0;
}

export { FUNDING_CARD_FORGOTTEN };
export { isExpired, tokenFingerprint } from "./fundingCardPolicy.js";
