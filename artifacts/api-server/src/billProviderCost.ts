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

/**
 * The only provider whose cost figure comes from the provider.
 *
 * VTpass returns `total_amount` — what it charged our prepaid wallet. 9PSB returns no price, so its
 * caller supplies our own catalogue figure. Anything that treats a cost as EVIDENCE rather than as an
 * estimate must check this first.
 */
export const PROVIDER_REPORTED_COST_PROVIDER = "vtpass";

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
    await journalVasMargin(facts, margin);
  } catch (err: any) {
    console.error(
      `[BillCost] could not record provider cost for tx ${facts.transactionId}: ${String(err?.message ?? err)}`,
    );
  }
}

/**
 * Make `asset:vas_prepaid` mean what its name says: the position we hold with the VAS provider.
 *
 * ## The problem this fixes
 *
 * The posting rules credit `asset:vas_prepaid` with the CUSTOMER'S PRICE, because that is the only
 * figure on the `transactions` row. But the customer's price is not what left our prepaid float — the
 * float was drawn down by the provider's `total_amount`, and the difference is our margin. So the
 * account was overstating the drawdown by the margin on every vend, which made it impossible to
 * compare against the balance VTpass reports.
 *
 * A second balanced pair corrects it, exactly as the transfer fee is split at settlement: the main
 * posting encumbers the full customer price, and this moves the margin out of the asset and into
 * income. `asset:vas_prepaid` is then credited by the wholesale cost alone.
 *
 * ## Why only when the provider reported the figure
 *
 * This runs for VTpass and NOT for 9PSB, and the distinction is the whole point. VTpass's
 * `total_amount` is what it actually charged our wallet. 9PSB reports no price at all, so its caller
 * passes `opts.providerCost` — OUR OWN CATALOGUE FIGURE. Journalling an estimate as though it were a
 * measured drawdown would put a number in the books that reads as fact and is not, which is worse
 * than leaving the gap visible. 9PSB vends therefore keep the customer's price against
 * `asset:vas_prepaid`, and the VAS reconciliation reports that portion as un-evidenced rather than
 * quietly folding it in.
 *
 * A NEGATIVE margin — selling below cost, usually a fallback provider on a worse rate — posts the
 * other way, into `expense:provider_fees`. It is a real loss and it belongs in an expense account
 * rather than being clamped at zero.
 */
async function journalVasMargin(facts: ProviderCostFacts, margin: number): Promise<void> {
  if (facts.provider !== PROVIDER_REPORTED_COST_PROVIDER) return;
  if (!Number.isFinite(margin) || margin === 0) return;

  const { postPlatformPair } = await import("./ledgerPost.js");
  const minor = Math.round(Math.abs(margin) * 100);
  if (minor <= 0) return;

  await postPlatformPair(
    margin > 0
      ? {
          ref: `vas:margin:${facts.transactionId}`,
          kind: "vas_margin",
          debitCode: "asset:vas_prepaid",
          creditCode: "income:fees",
          amountMinor: minor,
          sourceTable: "platform_revenue",
          sourceId: String(facts.transactionId),
          metadata: { provider: facts.provider, kind: facts.kind, wholesale: facts.totalCharged },
        }
      : {
          ref: `vas:loss:${facts.transactionId}`,
          kind: "vas_negative_margin",
          debitCode: "expense:provider_fees",
          creditCode: "asset:vas_prepaid",
          amountMinor: minor,
          sourceTable: "platform_revenue",
          sourceId: String(facts.transactionId),
          metadata: { provider: facts.provider, kind: facts.kind, wholesale: facts.totalCharged },
        },
  );
}
