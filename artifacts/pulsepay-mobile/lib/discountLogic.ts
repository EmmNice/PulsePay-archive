import type { DiscountQuote } from '@workspace/money-rules';

/**
 * How mobile advertises a discount on a plan.
 *
 * Only the WORDING lives here. The discount itself — what the customer actually pays — is
 * `quoteDiscount` in `@workspace/money-rules`, shared with every other client so the amount can never
 * differ. The badge is product copy and is allowed to: mobile says "Save 2%".
 */
export function discountBadge(quote: DiscountQuote): string | null {
  if (quote.discount <= 0) return null;
  if (quote.percent) return `Save ${quote.percent}%`;
  return `Save ₦${quote.discount.toLocaleString('en-NG')}`;
}
