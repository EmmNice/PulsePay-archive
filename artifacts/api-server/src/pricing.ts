import { db } from "./db";
import { adminPricingTiers } from "@workspace/db";
import { users, transactions } from "@workspace/db";
import { eq, and, asc, sql } from "drizzle-orm";
import { psbDisbursementCost } from "./fees";
import { getControl, getControlNumber } from "./controls";
import { BUSINESS_TIMEZONE, zonedDayBounds } from "./time/businessDay";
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

// ─────────────────────────────────────────────────────────────────────────────
// PULSEPAY-TO-PULSEPAY PRICING
// ─────────────────────────────────────────────────────────────────────────────
//
// Its own transfer type with its own rule, set by admins in `bank_controls` (controls.ts:
// p2p_pricing_mode, p2p_free_daily_allowance, p2p_fee_after_allowance, p2p_allowance_reset). The
// bank-transfer brackets above are not consulted and not changed.
//
// So "every PulsePay transfer is free", "5 free a day, then ₦10" and "nothing free, ₦10 each" are
// all configuration, not code: the 9PSB arrangement can change without a release.
//
// The fee is charged to the SENDER, on top of the amount; the recipient always receives the full
// amount. Counted per customer, per window, from the ledger itself (their completed `transfer_out`
// rows), inside the transfer's transaction and after the per-customer spend lock — so two transfers
// sent at the same moment cannot both take the last free slot, and an idempotent replay (which
// inserts nothing) never uses one up.

export type P2PPricingMode = "free" | "allowance";
export type P2PAllowanceReset = "lagos_day" | "rolling_24h";

export interface P2PPricingConfig {
  mode: P2PPricingMode;
  freePerDay: number;
  feeAfterAllowance: number;
  reset: P2PAllowanceReset;
}

export interface P2PFeeQuote {
  transferType: "pulsepay";
  fee: number;
  feeType: "free_unlimited" | "free_allowance" | "after_allowance";
  /** null when unlimited. */
  freePerDay: number | null;
  /** Free transfers left in the current window AFTER this one; null when unlimited. */
  freeRemaining: number | null;
  /** Transfers already sent in the current window, before this one. */
  usedInWindow: number;
  reset: P2PAllowanceReset;
  /** When the allowance next refills (lagos_day), or null (rolling_24h / unlimited). */
  resetsAt: string | null;
  /** A sentence both apps can show as-is. */
  summary: string;
}

const P2P_TYPE = "transfer_out";
export const P2P_FEE_TRANSACTION_TYPE = "p2p_transfer_fee";

export async function loadP2PPricing(exec: any = db): Promise<P2PPricingConfig> {
  const mode = String(await getControl("p2p_pricing_mode", exec)).toLowerCase() === "allowance" ? "allowance" : "free";
  const reset = String(await getControl("p2p_allowance_reset", exec)).toLowerCase() === "rolling_24h" ? "rolling_24h" : "lagos_day";
  const freePerDay = Math.max(0, Math.floor(await getControlNumber("p2p_free_daily_allowance", exec)));
  const feeAfterAllowance = Math.max(0, koboToNumber(toKobo(await getControlNumber("p2p_fee_after_allowance", exec))));
  return { mode, freePerDay, feeAfterAllowance, reset };
}

/** Start (and, for a calendar day, the end) of the window a customer's allowance is counted in. */
export async function p2pAllowanceWindow(reset: P2PAllowanceReset, now: Date = new Date()): Promise<{ since: Date; resetsAt: Date | null }> {
  if (reset === "rolling_24h") return { since: new Date(now.getTime() - 24 * 60 * 60 * 1000), resetsAt: null };
  const { start, end } = zonedDayBounds(now, BUSINESS_TIMEZONE);
  return { since: start, resetsAt: new Date(end.getTime() + 1) };
}

/** The decision, with no I/O. */
export function quoteP2PTransferFee(config: P2PPricingConfig, usedInWindow: number, resetsAt: Date | null): P2PFeeQuote {
  const used = Math.max(0, Math.floor(usedInWindow));
  const base = { transferType: "pulsepay" as const, usedInWindow: used, reset: config.reset };

  if (config.mode === "free") {
    return {
      ...base,
      fee: 0,
      feeType: "free_unlimited",
      freePerDay: null,
      freeRemaining: null,
      resetsAt: null,
      summary: "PulsePay transfers are free.",
    };
  }

  const window = config.reset === "lagos_day" ? "today" : "in the last 24 hours";
  if (used < config.freePerDay) {
    const left = config.freePerDay - used - 1;
    return {
      ...base,
      fee: 0,
      feeType: "free_allowance",
      freePerDay: config.freePerDay,
      freeRemaining: left,
      resetsAt: resetsAt ? resetsAt.toISOString() : null,
      summary: `Free — ${left} free PulsePay ${left === 1 ? "transfer" : "transfers"} left ${window} after this one.`,
    };
  }

  const fee = config.feeAfterAllowance;
  return {
    ...base,
    fee,
    feeType: "after_allowance",
    freePerDay: config.freePerDay,
    freeRemaining: 0,
    resetsAt: resetsAt ? resetsAt.toISOString() : null,
    summary:
      fee > 0
        ? config.freePerDay > 0
          ? `You've used your ${config.freePerDay} free PulsePay transfers ${window}. This one costs ₦${fee.toLocaleString("en-NG", { minimumFractionDigits: 2 })}.`
          : `PulsePay transfers cost ₦${fee.toLocaleString("en-NG", { minimumFractionDigits: 2 })} each.`
        : "PulsePay transfers are free.",
  };
}

async function countP2PSends(exec: any, walletId: number, since: Date): Promise<number> {
  const [row] = await exec
    .select({ n: sql<number>`count(*)::int` })
    .from(transactions)
    .where(
      and(
        eq(transactions.fromWalletId, walletId),
        eq(transactions.type, P2P_TYPE),
        eq(transactions.status, "completed"),
        sql`${transactions.createdAt} >= ${since.toISOString()}`,
      ),
    );
  return Number(row?.n ?? 0);
}

/** What the next PulsePay transfer from this wallet would cost. Read-only. */
export async function previewP2PTransferFee(walletId: number, now: Date = new Date()): Promise<P2PFeeQuote> {
  const config = await loadP2PPricing();
  if (config.mode === "free") return quoteP2PTransferFee(config, 0, null);
  const { since, resetsAt } = await p2pAllowanceWindow(config.reset, now);
  return quoteP2PTransferFee(config, await countP2PSends(db, walletId, since), resetsAt);
}

/**
 * The fee for the PulsePay transfer being written in `tx`. Call after the spend lock is held
 * (assertSpendWithinLimits) and before the sender is debited.
 */
export async function applyP2PTransferFee(walletId: number, tx: any, now: Date = new Date()): Promise<P2PFeeQuote> {
  const config = await loadP2PPricing(tx);
  if (config.mode === "free") return quoteP2PTransferFee(config, 0, null);
  const { since, resetsAt } = await p2pAllowanceWindow(config.reset, now);
  return quoteP2PTransferFee(config, await countP2PSends(tx, walletId, since), resetsAt);
}
