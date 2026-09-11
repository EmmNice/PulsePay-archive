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
import { adminPricingTiers } from "@workspace/db";
import { users } from "@workspace/db";
import { eq, and, asc, sql } from "drizzle-orm";
import { psbDisbursementCost } from "./fees";
import { getControlNumber } from "./controls";
import { toKobo, koboToNumber, subKobo, maxKobo } from "./money";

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
  /** What 9PSB charges us to execute this disbursement (₦10/₦20/₦40). */
  wholesaleCost: number;
  /** fee − wholesaleCost. Negative means this transfer loses money. */
  netMargin: number;
}

/**
 * The smallest bank transfer PulsePay will accept, in naira.
 *
 * ## Why this is a named constant and why it lives beside the fee
 *
 * It was the literal `100` inside `if (isNaN(parsed) || parsed < 100)` in the transfer route, and
 * the figure appeared nowhere else — not in the API, not in the app. So the ONLY way a customer
 * could discover it was to enter an amount, enter their transfer PIN, and be refused. That is the
 * defect: a rule known before the request began was disclosed after the customer had authorised.
 *
 * Worse than an inconvenience, because of what a PIN entry costs. Four wrong transaction PINs pause
 * money-out for 24 hours, and the card funding screen already carries a comment about exactly this
 * hazard — "an amount typo could cost a day of transfers" — after the same bug was fixed there. The
 * transfer screen never got the fix.
 *
 * It sits next to the fee deliberately. At the floor the ₦50 fee is 50% of a ₦100 transfer, so the
 * minimum and the fee are one disclosure, not two: a customer told "minimum ₦100" without being
 * told "plus ₦50" has been told half of it. Both are now returned by
 * `GET /api/pricing/fee-preview` so the client states the same numbers the server will enforce,
 * rather than a copy that can drift from them.
 */
export const MINIMUM_TRANSFER_NGN = 100;

// ─── The pricing brackets ─────────────────────────────────────────────────────

/**
 * One amount bracket. The operator sets the PRICE; the boundaries are fixed here.
 */
export interface PricingBracket {
  /** How the bracket reads to an operator. */
  label: string;
  /** Inclusive lower bound, naira. */
  minAmount: number;
  /** Inclusive upper bound, naira. `null` on the top bracket = unbounded. */
  maxAmount: number | null;
}

/**
 * THE canonical transfer pricing brackets — the single source of truth.
 *
 * ## Why this is a constant and not just rows in a table
 *
 * These are **amount brackets, not customer tiers**. They say nothing about who the customer
 * is; they only answer "how much is being sent, and therefore which configured price applies".
 * The operator enters a price for each one and the backend selects by amount.
 *
 * Both the seed and the realignment migration build from this array, and
 * `pricing-brackets.test.ts` asserts the admin UI's displayed boundaries match it value for
 * value. That parity is the point: boundaries duplicated in a form and in the fee engine are
 * boundaries that drift, and when they drift the screen shows one price while the debit uses
 * another.
 *
 * ## Why the upper bounds carry `.99`
 *
 * The brackets read as "₦0 – ₦9,999" and "₦10,000 – ₦49,999", and the stored bounds are
 * 9,999.99 and 49,999.99 rather than 9,999 and 49,999. A bound of exactly 9,999 would leave
 * ₦9,999.50 matching NO bracket, and an unmatched amount falls through to the flat-rate
 * fallback — a real defect that shipped once already (see migrate_flat_pricing.ts, where bands
 * were a full naira apart and every amount carrying kobo missed them). Each upper bound is one
 * kobo below the next lower bound, so the set is contiguous with no gaps and no overlaps.
 */
export const PRICING_BRACKETS: readonly PricingBracket[] = [
  { label: "₦0 – ₦9,999",           minAmount: 0,       maxAmount: 9_999.99 },
  { label: "₦10,000 – ₦49,999",     minAmount: 10_000,  maxAmount: 49_999.99 },
  { label: "₦50,000 – ₦199,999",    minAmount: 50_000,  maxAmount: 199_999.99 },
  { label: "₦200,000 – ₦499,999",   minAmount: 200_000, maxAmount: 499_999.99 },
  { label: "₦500,000 and above",    minAmount: 500_000, maxAmount: null },
];

/**
 * The most 9PSB can charge us for a transfer priced in this bracket.
 *
 * `psbDisbursementCost` is monotonic in amount, so the worst case is the cost at the bracket's
 * TOP — and for the unbounded bracket that is the top rate. This is the floor a price must
 * clear: a fee below it means every transfer at the expensive end of the bracket loses money,
 * quietly, on a path that otherwise looks like it is working.
 */
export function bracketProviderCostCeiling(bracket: Pick<PricingBracket, "maxAmount">): number {
  return psbDisbursementCost(bracket.maxAmount ?? Number.POSITIVE_INFINITY);
}

/**
 * The lowest price that does not lose money anywhere in this bracket.
 *
 * Break-even, not a margin: the operator decides the margin, this only refuses a loss.
 */
export function minimumFeeForAmountRange(maxAmount: number | null): number {
  return psbDisbursementCost(maxAmount ?? Number.POSITIVE_INFINITY);
}

// ─── Tier Loading ──────────────────────────────────────────────────────────────

/**
 * Load all active pricing tiers ordered by amount range.
 *
 * NOT cached — every call hits the DB, which is what makes an admin's fee change
 * take effect immediately with no redeploy.
 *
 * Pass `tx` when calling from inside a transaction; see the note on Executor in
 * controls.ts for why borrowing a second pool connection there is dangerous.
 */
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

// ─── Fallback pricing (no tier matched) ───────────────────────────────────────

/**
 * Fee to use when NO active tier covers the amount.
 *
 * This exists because the previous behaviour was to charge ₦0, which meant an
 * empty or misconfigured `admin_pricing_tiers` table made every bank transfer
 * free to the user while PulsePay still paid 9PSB ₦10–₦40 per disbursement —
 * a silent, unbounded loss with no ledger entry.
 *
 *   standard → `outbound_fee_flat_rate` control (spec default ₦50)
 *   token    → break-even, i.e. exactly the 9PSB wholesale cost, so a free
 *              transfer token can never put the platform underwater.
 */
async function getFallbackTierFees(
  amount: number,
  exec: Pick<typeof db, "select"> = db,
): Promise<{ standardFee: number; tokenFee: number }> {
  const flat = await getControlNumber("outbound_fee_flat_rate", exec);
  const breakEven = psbDisbursementCost(amount);
  // Never quote below break-even, even if an admin sets the flat rate very low.
  // Compared in exact kobo (Module 5A) so a value like 40.00 vs 39.999999 cannot
  // pick the wrong branch.
  return { standardFee: koboToNumber(maxKobo(flat, breakEven)), tokenFee: breakEven };
}

/**
 * Seed the three default pricing tiers, but ONLY when the table is empty.
 * Existing rows (including admin edits and deactivations) are never touched.
 *
 * Bands mirror 9PSB's wholesale rate card so `token_fee` is genuinely
 * break-even; `standard_fee` starts at the ₦50 spec default and is fully
 * admin-editable afterwards via /api/admin/pricing-tiers.
 */
export async function seedDefaultPricingTiers(): Promise<void> {
  const existing = await db.select({ id: adminPricingTiers.id }).from(adminPricingTiers).limit(1);
  if (existing.length > 0) return; // admin owns this table from here on

  /*
   * Built from PRICING_BRACKETS so a boundary exists in exactly one place. The starting price is
   * the flat ₦50 the platform already charges — safely above the ₦40 worst-case provider cost in
   * every bracket — and the operator then sets each bracket's real price. `tokenFee` is NOT an
   * operator input: it is the break-even figure by definition, so it is derived from the provider
   * cost at the bracket's top and can never be configured into a loss.
   */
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

// ─── Tier configuration audit ─────────────────────────────────────────────────

export interface TierAuditIssue {
  kind: "no_tiers" | "gap" | "overlap" | "below_cost" | "uncovered_top";
  severity: "warning" | "critical";
  message: string;
}

/**
 * Inspect the configured tiers for money-losing or unreachable configurations.
 *
 * Reports rather than rejects: an admin building tiers one row at a time will
 * legitimately pass through gapped intermediate states, so blocking writes would
 * be hostile. The point is that a gap or a below-cost fee should never be
 * INVISIBLE — which is exactly how the original ₦0-fee bug survived.
 *
 * Note `psbDisbursementCost` is monotonic in amount, so a tier's worst-case
 * provider cost is simply the cost at its upper bound.
 */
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
    // Compare in integer kobo. Doing this in naira floats is wrong: the adjacent
    // pair 9999.99 → 10000.00 evaluates to 0.010000000000218 in binary floating
    // point, which a `> 0.01` test reads as a gap when the bands are contiguous.
    const koboGap = subKobo(toKobo(cur.minAmount), toKobo(prev.maxAmount));
    // Bands are contiguous when they differ by exactly one kobo.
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

/** Log tier misconfigurations at boot so they show up in deploy logs. */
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

// ─── Fee Calculator ───────────────────────────────────────────────────────────

/**
 * Preview the fee for a given amount WITHOUT consuming a token.
 * Used by the transfer form so the user can see what they'll pay.
 */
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
    usedToken: hasToken, // preview only — token NOT consumed yet
    tokensRemaining: tokens,
    tierId: tier?.id ?? null,
    tierLabel: tier ? tier.label : "Standard (flat fallback)",
    feeType: hasToken ? "token" : "standard",
    wholesaleCost,
    // Exact kobo subtraction — this figure is persisted to platform_revenue and
    // aggregated for profit reporting, so drift here becomes wrong accounts.
    netMargin: koboToNumber(subKobo(toKobo(fee), toKobo(wholesaleCost))),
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
  // Read tiers and controls through `tx`, never the global pool — see the
  // Executor note in controls.ts (avoids a two-connections-per-transfer deadlock).
  const tiers = await getPricingTiers(tx);
  const tier = getTierForAmount(amount, tiers);
  // No matching tier is a MISCONFIGURATION, not a licence to transfer for free.
  const fallback = tier ? null : await getFallbackTierFees(amount, tx);
  if (!tier) {
    console.warn(
      `[Pricing] No active tier covers ₦${amount}; falling back to flat ₦${fallback!.standardFee} ` +
      `(token ₦${fallback!.tokenFee}). Configure admin_pricing_tiers to remove this warning.`,
    );
  }

  // Atomically decrement token if available (GREATEST prevents going below 0)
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
