/**
 * What to print where a subscription's price goes.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## The reported defect
 *
 * The subscription card showed ₦4,400.00; the billing history for the same subscription showed
 * ₦4,600.00. Both figures were correct. ₦4,400 is `subscriptions.amount`, the stored PACKAGE price.
 * ₦4,600 is what was debited — that package plus the `vas_convenience_fees` convenience fee the
 * engine adds to every cable and electricity cycle. The card stated the smaller number, with no
 * qualifier, and nothing on screen reconciled them.
 *
 * ## Why the two numbers are not made equal
 *
 * There is no honest way to do it. Showing ₦4,400 as the charge hides a fee the customer really
 * paid; showing ₦4,600 as the package price misstates what the package costs. So each figure is
 * labelled instead — the total leads, because that is the money leaving the wallet, and the caption
 * names the two parts it is made of.
 *
 * ## Why the wording is "Expected"
 *
 * `subscriptions.amount` can drift from the live package price. For cable and data the api-server's
 * `subscriptions/pricing.ts` re-prices the package from the provider's catalogue on every cycle and
 * deliberately never writes the new base back to the row, so the stored amount is last cycle's
 * base. The fee is read live from `bank_controls` too. The figure is the charge to expect, described
 * as such, rather than a quote.
 *
 * ## This is a deliberate copy of the mobile helper
 *
 * `pulsepay-mobile/lib/subscriptionsLogic.ts` carries `subscriptionChargeDisplay`, and this is the
 * same rules in the same order. Duplicated rather than shared for the reason every other pair in
 * `webMobileLogicParity.test.ts`'s list is duplicated: there is no shared runtime package between
 * the two clients. `__tests__/subscriptionCharge.test.ts` runs both implementations against one
 * table of cases, which is what actually stops them drifting — the two figures on a customer's
 * screen must not depend on which client they opened.
 */

/** The display fields `GET /api/subscriptions` attaches on read. Both absent when there is no fee. */
export interface SubscriptionChargeSource {
  /** The stored package price. */
  amount?: string | number | null;
  /** The convenience fee included in `displayExpectedTotal`. */
  displayConvenienceFee?: string | number | null;
  /** Package price + convenience fee. */
  displayExpectedTotal?: string | number | null;
}

export interface SubscriptionChargeDisplay {
  /** The figure to show large. The expected total when there is a fee, else the stored amount. */
  headline: string;
  /** What the headline is made of. Null when there is nothing to explain. */
  caption: string | null;
}

/**
 * The headline figure and its breakdown.
 *
 * Falls back to the stored amount alone — no caption, never an empty caption line — for an older
 * server that sends no fee fields, for a fee of zero (the server omits both fields rather than
 * sending "0.00"), and for anything unparseable. The stored amount is a real number the customer can
 * act on; a half-parsed total is not.
 */
export function subscriptionChargeDisplay(
  sub: SubscriptionChargeSource,
  formatMoney: (amount: number) => string,
): SubscriptionChargeDisplay {
  const base = Number(sub.amount);
  const plain = { headline: formatMoney(base), caption: null };

  const fee = Number(sub.displayConvenienceFee);
  const total = Number(sub.displayExpectedTotal);

  // Every one of these has to hold, or the breakdown would explain the headline wrongly.
  if (sub.displayConvenienceFee == null || sub.displayExpectedTotal == null) return plain;
  if (!Number.isFinite(base) || base <= 0) return plain;
  if (!Number.isFinite(fee) || fee <= 0) return plain;
  if (!Number.isFinite(total) || total <= 0) return plain;

  return {
    headline: formatMoney(total),
    caption: `Expected: ${formatMoney(base)} package + ${formatMoney(fee)} fee`,
  };
}
