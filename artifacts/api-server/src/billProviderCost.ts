/**
 * What a bill vend actually cost us, from the provider's own numbers.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why this is separate from the customer's price
 *
 * PulsePay prices a bill BEFORE it knows which provider will serve it, and that ordering is
 * deliberate: the debit must not depend on who happens to answer, or the amount a customer is
 * charged would vary with a provider's availability. So the customer-facing quote
 * (`billerDiscounts.ts`, `fees.ts`) stays provider-independent and this module records, after the
 * fact, what the vend really cost.
 *
 * Until now nothing could. `recordRevenue("airtime_commission", …)` books
 * `wholesaleCost = <what the customer paid>` and `netMargin = <the discount we withheld>` —
 * which is the best available estimate when the provider never tells you its own price, and 9PSB
 * VAS does not. VTpass does: every reply carries `amount` (face value), `commission` (what they
 * pay us) and `total_amount` (what our prepaid wallet was debited). `total_amount` is the first
 * genuine wholesale figure in this pipeline.
 *
 * ## Why a negative margin is recorded rather than clamped
 *
 * A fallback vend is priced from the primary provider's economics. If the fallback's rate is
 * worse, the real margin is smaller — possibly below zero — and that is exactly the fact worth
 * knowing. Clamping it at zero, or declining to write the row, would hide the one signal that
 * says "the fallback is costing us money", which is the failure this module exists to make
 * visible. It is logged at error level for the same reason.
 */

import { storage } from "./storage.js";

export const BILL_PROVIDER_COST_TYPE = "bill_provider_cost";

export interface ProviderCostFacts {
  provider: string;
  kind: string;
  transactionId: number;
  /** Face value delivered to the customer. */
  faceValue: number;
  /** What the provider pays us back. */
  commission: number;
  /** What the provider actually charged our account. The real wholesale cost. */
  totalCharged: number;
  /** What PulsePay debited the customer. */
  customerPaid: number;
  rate?: string | null;
}

/** The margin on one vend: what the customer paid, less what the provider charged us. */
export function realMargin(facts: Pick<ProviderCostFacts, "customerPaid" | "totalCharged">): number {
  return Number((facts.customerPaid - facts.totalCharged).toFixed(2));
}

/**
 * Record the true cost of a vend.
 *
 * Never throws: this is accounting that happens after the customer has already been served, and
 * a failure to write a revenue row must not turn a delivered top-up into an error. It is logged
 * loudly instead, because a missing cost row is a hole in reconciliation rather than a hole in
 * the ledger.
 */
export async function recordProviderCost(facts: ProviderCostFacts): Promise<void> {
  const margin = realMargin(facts);
  try {
    if (margin < 0) {
      /*
       * Loud, and at error level. A negative margin means we sold below cost — almost always
       * because a fallback provider's rate is worse than the primary's, which the pre-vend quote
       * cannot know. Nothing is broken and no customer is affected, but somebody has to decide
       * whether to keep routing this product here.
       */
      console.error(
        `[BillCost] NEGATIVE MARGIN on ${facts.kind} tx ${facts.transactionId} via ${facts.provider}: ` +
          `customer paid ₦${facts.customerPaid.toFixed(2)}, ${facts.provider} charged ` +
          `₦${facts.totalCharged.toFixed(2)} (face ₦${facts.faceValue.toFixed(2)}, ` +
          `commission ₦${facts.commission.toFixed(2)}${facts.rate ? `, rate ${facts.rate}` : ""}) ` +
          `→ margin ₦${margin.toFixed(2)}. Review this product's routing or its negotiated rate.`,
      );
    }
    await storage.recordRevenue(
      BILL_PROVIDER_COST_TYPE,
      margin,
      String(facts.transactionId),
      `${facts.kind} via ${facts.provider}: face ₦${facts.faceValue.toFixed(2)}, ` +
        `charged ₦${facts.totalCharged.toFixed(2)}, commission ₦${facts.commission.toFixed(2)}` +
        `${facts.rate ? ` @ ${facts.rate}` : ""}`,
      // The provider's own figure as the wholesale cost — measured, not estimated.
      { wholesaleCost: facts.totalCharged, netMargin: margin },
    );
  } catch (err: any) {
    console.error(
      `[BillCost] could not record provider cost for tx ${facts.transactionId}: ${String(err?.message ?? err)}`,
    );
  }
}
