/**
 * Why a bill package cannot be bought right now, in words a customer can act on.
 *
 * ## Why this exists
 *
 * The storefront sends every product with `purchasable` and `unavailableReason`, but the customer
 * screens only rendered the ones with a price. An unpriced or unmapped bouquet therefore vanished from
 * the list entirely. To someone who bought it last month, the package they are looking for has simply
 * gone, with nothing on screen to say why or whether it is coming back — and the most likely next step
 * is a support ticket asking where it went.
 *
 * ## Why the copy lives here and not on the server
 *
 * The server's `VEND_REFUSAL_MESSAGE` answers a different question: it explains a refusal *after* an
 * attempt, so every line ends with "Nothing has been charged." Nothing has been attempted here — the
 * customer is still browsing — so that reassurance would be confusing rather than reassuring. These are
 * shorter, present-tense, and sit under a greyed-out row.
 *
 * No vendor is named in any of them. A customer buys from PulsePay; which partner a package is routed
 * through is PulsePay's business, and naming one in customer copy makes it wrong the day it changes.
 */
export type PackageUnavailableReason =
  | "UNKNOWN_BILLER"
  | "UNKNOWN_PRODUCT"
  | "PRODUCT_DISABLED"
  | "BILLER_DISABLED"
  | "NOT_MAPPED"
  | "PRICE_UNAVAILABLE"
  | "PRODUCT_WITHDRAWN"
  | "PRICE_CHANGED"
  | "RETAIL_PRICE_UNSET";

const REASONS: Record<PackageUnavailableReason, string> = {
  UNKNOWN_BILLER: "Not available",
  UNKNOWN_PRODUCT: "Not available",
  // Deliberately the same sentence for three different internal causes. "Disabled", "not mapped" and
  // "no price set" are distinctions for an operator; to a customer they are one fact — they cannot buy
  // it today and it may come back. Exposing the difference would leak how the catalogue is configured.
  PRODUCT_DISABLED: "Unavailable right now",
  BILLER_DISABLED: "Unavailable right now",
  NOT_MAPPED: "Unavailable right now",
  RETAIL_PRICE_UNSET: "Not on sale right now",
  PRICE_UNAVAILABLE: "Price unavailable — try again shortly",
  PRICE_CHANGED: "Price just changed — reopen to see the new amount",
  PRODUCT_WITHDRAWN: "No longer offered",
};

/** The fallback is deliberately vague rather than alarming: an unrecognised code is our bug, not theirs. */
const FALLBACK = "Unavailable right now";

export function packageUnavailableLabel(reason: string | null | undefined): string {
  if (!reason) return FALLBACK;
  return REASONS[reason as PackageUnavailableReason] ?? FALLBACK;
}

export interface AvailabilityFlags {
  purchasable?: boolean;
  amount?: number | null;
  unavailableReason?: string | null;
}

/**
 * Whether a package can be selected.
 *
 * Both conditions matter. `purchasable` is the server's verdict, and a null `amount` is independently
 * disqualifying because a row with no price cannot be totalled, quoted or confirmed — the screen would
 * have to render "₦NaN" to show it.
 */
export function isPackagePurchasable(pkg: AvailabilityFlags): boolean {
  if (pkg.purchasable === false) return false;
  return typeof pkg.amount === "number" && Number.isFinite(pkg.amount);
}
