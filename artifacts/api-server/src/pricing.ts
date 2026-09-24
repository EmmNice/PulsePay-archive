import { db } from "./db";
import { adminPricingTiers } from "@workspace/db";
import { users } from "@workspace/db";
import { eq, and, asc, sql } from "drizzle-orm";
import { psbDisbursementCost } from "./fees";
import { getControlNumber } from "./controls";
import { toKobo, koboToNumber, subKobo, maxKobo } from "./money";

export interface FeeTier {
  id: number;
  label: string;
  minAmount: number;
  maxAmount: number | null;
  standardFee: number;
  tokenFee: number;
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
  wholesaleCost: number;
  netMargin: number;
}

export const MINIMUM_TRANSFER_NGN = 100;

export interface PricingBracket {
  label: string;
  minAmount: number;
  maxAmount: number | null;
}

export const PRICING_BRACKETS: readonly PricingBracket[] = [
  { label: "₦0 – ₦9,999",           minAmount: 0,       maxAmount: 9_999.99 },
  { label: "₦10,000 – ₦49,999",     minAmount: 10_000,  maxAmount: 49_999.99 },
  { label: "₦50,000 – ₦199,999",    minAmount: 50_000,  maxAmount: 199_999.99 },
  { label: "₦200,000 – ₦499,999",   minAmount: 200_000, maxAmount: 499_999.99 },
  { label: "₦500,000 and above",    minAmount: 500_000, maxAmount: null },
];

export function bracketProviderCostCeiling(bracket: Pick<PricingBracket, "maxAmount">): number {
  return psbDisbursementCost(bracket.maxAmount ?? Number.POSITIVE_INFINITY);
}

export function minimumFeeForAmountRange(maxAmount: number | null): number {
  return psbDisbursementCost(maxAmount ?? Number.POSITIVE_INFINITY);
}

export async function getPricingTiers(exec: Pick<typeof db, "select"> = db): Promise<FeeTier[]> {
  const rows = await exec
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

export function getTierForAmount(amount: number, tiers: FeeTier[]): FeeTier | null {
  const sorted = [...tiers].sort((a, b) => a.minAmount - b.minAmount);
  for (const tier of sorted) {
    if (amount >= tier.minAmount && (tier.maxAmount === null || amount <= tier.maxAmount)) {
      return tier;
    }
  }
  return null;
}

async function getFallbackTierFees(
  amount: number,
  exec: Pick<typeof db, "select"> = db,
): Promise<{ standardFee: number; tokenFee: number }> {
  const flat = await getControlNumber("outbound_fee_flat_rate", exec);
  const breakEven = psbDisbursementCost(amount);
  return { standardFee: koboToNumber(maxKobo(flat, breakEven)), tokenFee: breakEven };
}

export async function seedDefaultPricingTiers(): Promise<void> {
  const existing = await db.select({ id: adminPricingTiers.id }).from(adminPricingTiers).limit(1);
  if (existing.length > 0) return;

  await db.insert(adminPricingTiers).values(
    PRICING_BRACKETS.map((b, i) => ({
      label: b.label,
      minAmount: b.minAmount.toFixed(2),
      maxAmount: b.maxAmount != null ? b.maxAmount.toFixed(2) : null,
      standardFee: Math.max(50, bracketProviderCostCeiling(b)).toFixed(2),
      tokenFee: bracketProviderCostCeiling(b).toFixed(2),
      sortOrder: i + 1,
    })),
  );
  console.log(`[Pricing] Seeded ${PRICING_BRACKETS.length} transfer pricing brackets (table was empty).`);
}

export interface TierAuditIssue {
  kind: "no_tiers" | "gap" | "overlap" | "below_cost" | "uncovered_top";
  severity: "warning" | "critical";
  message: string;
}

export function auditPricingTiers(tiers: FeeTier[]): TierAuditIssue[] {
  const issues: TierAuditIssue[] = [];
  const active = tiers.filter((t) => t.isActive).sort((a, b) => a.minAmount - b.minAmount);

  if (active.length === 0) {
    issues.push({
      kind: "no_tiers",
      severity: "critical",
      message: "No active pricing tiers. Every transfer is priced by the outbound_fee_flat_rate fallback.",
    });
    return issues;
  }

  if (active[0].minAmount > 0) {
    issues.push({
      kind: "gap",
      severity: "warning",
      message: `Amounts below ₦${active[0].minAmount} match no tier and use the flat fallback.`,
    });
  }

  for (let i = 1; i < active.length; i++) {
    const prev = active[i - 1];
    const cur = active[i];
    if (prev.maxAmount === null) {
      issues.push({
        kind: "overlap",
        severity: "warning",
        message: `"${prev.label}" is unbounded, so "${cur.label}" can never be reached.`,
      });
      continue;
    }
    const koboGap = subKobo(toKobo(cur.minAmount), toKobo(prev.maxAmount));
    if (koboGap > 1) {
      issues.push({
        kind: "gap",
        severity: "warning",
        message: `Gap between "${prev.label}" (max ₦${prev.maxAmount}) and "${cur.label}" ` +
                 `(min ₦${cur.minAmount}): amounts above ₦${prev.maxAmount} but below ₦${cur.minAmount} match no tier.`,
      });
    } else if (koboGap <= 0) {
      issues.push({
        kind: "overlap",
        severity: "warning",
        message: `"${prev.label}" and "${cur.label}" overlap at ₦${cur.minAmount}; the lower tier wins.`,
      });
    }
  }

  const top = active[active.length - 1];
  if (top.maxAmount !== null) {
    issues.push({
      kind: "uncovered_top",
      severity: "warning",
      message: `Amounts above ₦${top.maxAmount} match no tier and use the flat fallback.`,
    });
  }

  for (const t of active) {
    const worstCost = t.maxAmount === null ? psbDisbursementCost(Infinity) : psbDisbursementCost(t.maxAmount);
    for (const [feeName, fee] of [["standard_fee", t.standardFee], ["token_fee", t.tokenFee]] as const) {
      if (fee < worstCost) {
        issues.push({
          kind: "below_cost",
          severity: "critical",
          message: `"${t.label}" ${feeName} ₦${fee} is below the ₦${worstCost} 9PSB cost at the top of ` +
                   `its range — a transfer near ₦${t.maxAmount ?? "∞"} loses ₦${(worstCost - fee).toFixed(2)}.`,
        });
      }
    }
  }

  return issues;
}

export async function logPricingTierAudit(): Promise<void> {
  const issues = auditPricingTiers(await getPricingTiers());
  if (issues.length === 0) {
    console.log("[Pricing] Tier audit: no issues — full coverage, all fees at or above provider cost.");
    return;
  }
  for (const i of issues) {
    const tag = i.severity === "critical" ? "CRITICAL" : "warning";
    console.warn(`[Pricing] Tier audit ${tag}: ${i.message}`);
  }
}

export async function previewTransferFee(userId: string, amount: number): Promise<FeeResult> {
  const tiers = await getPricingTiers();
  const tier = getTierForAmount(amount, tiers);
  const fallback = tier ? null : await getFallbackTierFees(amount);

  const [userRow] = await db
    .select({ freeTransferTokens: users.freeTransferTokens })
    .from(users)
    .where(eq(users.id, userId));

  const tokens = userRow?.freeTransferTokens ?? 0;
  const hasToken = tokens > 0;

  const standardFee = tier ? tier.standardFee : fallback!.standardFee;
  const tokenFee = tier ? tier.tokenFee : fallback!.tokenFee;
  const fee = hasToken ? tokenFee : standardFee;
  const wholesaleCost = psbDisbursementCost(amount);

  return {
    fee,
    usedToken: hasToken,
    tokensRemaining: tokens,
    tierId: tier?.id ?? null,
    tierLabel: tier ? tier.label : "Standard (flat fallback)",
    feeType: hasToken ? "token" : "standard",
    wholesaleCost,
    netMargin: koboToNumber(subKobo(toKobo(fee), toKobo(wholesaleCost))),
  };
}

export async function applyTransferFee(userId: string, amount: number, tx: any): Promise<FeeResult> {
  const tiers = await getPricingTiers(tx);
  const tier = getTierForAmount(amount, tiers);
  const fallback = tier ? null : await getFallbackTierFees(amount, tx);
  if (!tier) {
    console.warn(
      `[Pricing] No active tier covers ₦${amount}; falling back to flat ₦${fallback!.standardFee} ` +
      `(token ₦${fallback!.tokenFee}). Configure admin_pricing_tiers to remove this warning.`,
    );
  }

  const [updated] = await tx
    .update(users)
    .set({ freeTransferTokens: sql`GREATEST(0, ${users.freeTransferTokens} - 1)` })
    .where(and(eq(users.id, userId), sql`${users.freeTransferTokens} > 0`))
    .returning({ freeTransferTokens: users.freeTransferTokens });

  const usedToken = !!updated;
  const tokensRemaining = updated?.freeTransferTokens ?? 0;
  const standardFee = tier ? tier.standardFee : fallback!.standardFee;
  const tokenFee = tier ? tier.tokenFee : fallback!.tokenFee;
  const fee = usedToken ? tokenFee : standardFee;
  const wholesaleCost = psbDisbursementCost(amount);

  return {
    fee,
    usedToken,
    tokensRemaining,
    tierId: tier?.id ?? null,
    tierLabel: tier ? tier.label : "Standard (flat fallback)",
    feeType: usedToken ? "token" : "standard",
    wholesaleCost,
    netMargin: koboToNumber(subKobo(toKobo(fee), toKobo(wholesaleCost))),
  };
}
