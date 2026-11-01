import type { DiscountQuote } from '@workspace/money-rules';

/**
 * How mobile advertises a discount on a plan.
 *
 * Only the wording lives here. The amount the customer pays is `quoteDiscount` in
 * `@workspace/money-rules`, shared with every client. The badge copy may differ: mobile says "Save 2%".
 */
export function discountBadge(quote: DiscountQuote): string | null {
  if (quote.discount <= 0) return null;
  if (quote.percent) return `Save ${quote.percent}%`;
  return `Save ₦${quote.discount.toLocaleString('en-NG')}`;
}
