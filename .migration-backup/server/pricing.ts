/**
 * server/pricing.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Tier-Based Dynamic Transfer Fee Engine
 *
 * Admin sets fee tiers in the `admin_pricing_tiers` table.
 * Each tier defines a naira amount range and two fees:
 *   - standard_fee : our full fee (gateway cost + PulsePay margin)
 *   - token_fee    : break-even fee (gateway cost + stamp duty only, zero margin)
 *
 * When a user has `free_transfer_tokens > 0`, the backend atomically consumes
 * one token and applies the token_fee instead of standard_fee.
 * This is done via SELECT FOR UPDATE semantics inside the caller's db.transaction
 * to prevent race conditions (double-spend).
 */

import { db } from "./db";
import { adminPricingTiers } from "@shared/schema";
import { users } from "@shared/models/auth";
import { eq, and, asc, sql } from "drizzle-orm";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface FeeTier {
  id: number;
  label: string;
  minAmount: number;
  maxAmount: number | null; // null = top tier, no upper bound
  standardFee: number;     // NGN flat fee including margin
  tokenFee: number;        // NGN flat fee at break-even (no margin)
  isActive: boolean;
  sortOrder: number;
}

export interface FeeResult {
  fee: number;
  usedToken: boolean;
  tokensRemaining: number;
  tierId: number | null;
  tierLabel: string;
  feeType: "standard" | "token" | "none";
}

// ─── Tier Loading ──────────────────────────────────────────────────────────────

/** Load all active pricing tiers ordered by amount range. Cached per-request. */
export async function getPricingTiers(): Promise<FeeTier[]> {
  const rows = await db
    .select()
    .from(adminPricingTiers)
    .where(eq(adminPricingTiers.isActive, true))
    .orderBy(asc(adminPricingTiers.sortOrder), asc(adminPricingTiers.minAmount));

  return rows.map((t) => ({
    id: t.id,
    label: t.label,
    minAmount: parseFloat(String(t.minAmount)),
    maxAmount: t.maxAmount != null ? parseFloat(String(t.maxAmount)) : null,
    standardFee: parseFloat(String(t.standardFee)),
    tokenFee: parseFloat(String(t.tokenFee)),
    isActive: t.isActive,
    sortOrder: t.sortOrder ?? 0,
  }));
}

/** Find the first tier that covers this amount. */
export function getTierForAmount(amount: number, tiers: FeeTier[]): FeeTier | null {
  const sorted = [...tiers].sort((a, b) => a.minAmount - b.minAmount);
  for (const tier of sorted) {
    if (amount >= tier.minAmount && (tier.maxAmount === null || amount <= tier.maxAmount)) {
      return tier;
    }
  }
  return null;
}

// ─── Fee Calculator ───────────────────────────────────────────────────────────

/**
 * Preview the fee for a given amount WITHOUT consuming a token.
 * Used by the transfer form so the user can see what they'll pay.
 */
export async function previewTransferFee(userId: string, amount: number): Promise<FeeResult> {
  const tiers = await getPricingTiers();
  const tier = getTierForAmount(amount, tiers);

  if (!tier) {
    return { fee: 0, usedToken: false, tokensRemaining: 0, tierId: null, tierLabel: "Free", feeType: "none" };
  }

  const [userRow] = await db
    .select({ freeTransferTokens: users.freeTransferTokens })
    .from(users)
    .where(eq(users.id, userId));

  const tokens = userRow?.freeTransferTokens ?? 0;
  const hasToken = tokens > 0;

  return {
    fee: hasToken ? tier.tokenFee : tier.standardFee,
    usedToken: hasToken, // preview only — token NOT consumed yet
    tokensRemaining: tokens,
    tierId: tier.id,
    tierLabel: tier.label,
    feeType: hasToken ? "token" : "standard",
  };
}

/**
 * Atomically calculate the transfer fee AND consume a token if available.
 *
 * ⚠️  MUST be called inside the caller's db.transaction() so the token
 * decrement is rolled back if the wallet debit fails.
 *
 * @param userId  - the user making the transfer
 * @param amount  - NGN transfer amount
 * @param tx      - Drizzle transaction context from db.transaction()
 */
export async function applyTransferFee(userId: string, amount: number, tx: any): Promise<FeeResult> {
  const tiers = await getPricingTiers();
  const tier = getTierForAmount(amount, tiers);

  if (!tier) {
    return { fee: 0, usedToken: false, tokensRemaining: 0, tierId: null, tierLabel: "Free", feeType: "none" };
  }

  // Atomically decrement token if available (GREATEST prevents going below 0)
  const [updated] = await tx
    .update(users)
    .set({ freeTransferTokens: sql`GREATEST(0, ${users.freeTransferTokens} - 1)` })
    .where(and(eq(users.id, userId), sql`${users.freeTransferTokens} > 0`))
    .returning({ freeTransferTokens: users.freeTransferTokens });

  const usedToken = !!updated;
  const tokensRemaining = updated?.freeTransferTokens ?? 0;
  const fee = usedToken ? tier.tokenFee : tier.standardFee;

  return {
    fee,
    usedToken,
    tokensRemaining,
    tierId: tier.id,
    tierLabel: tier.label,
    feeType: usedToken ? "token" : "standard",
  };
}
