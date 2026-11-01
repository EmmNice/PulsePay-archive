/**
 * Why a bill package cannot be bought right now, in words a customer can act on.
 *
 * Unavailable packages are shown greyed out with a reason rather than hidden. The server's
 * `VEND_REFUSAL_MESSAGE` explains a refusal after an attempt ("Nothing has been charged."), so it
 * does not suit a customer who is still browsing. No vendor is named, because the routing partner
 * can change.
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
  // One sentence for three internal causes. "Disabled", "not mapped" and "no price set" matter to an
  // operator, and exposing them would leak how the catalogue is configured.
  PRODUCT_DISABLED: "Unavailable right now",
  BILLER_DISABLED: "Unavailable right now",
  NOT_MAPPED: "Unavailable right now",
  RETAIL_PRICE_UNSET: "Not on sale right now",
  PRICE_UNAVAILABLE: "Price unavailable — try again shortly",
  PRICE_CHANGED: "Price just changed — reopen to see the new amount",
  PRODUCT_WITHDRAWN: "No longer offered",
};

/** Vague rather than alarming: an unrecognised code is our bug, not theirs. */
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
 * Whether a package can be selected. Requires the server's `purchasable` verdict and a non-null
 * `amount`, since a row with no price cannot be totalled, quoted or confirmed.
 */
export function isPackagePurchasable(pkg: AvailabilityFlags): boolean {
  if (pkg.purchasable === false) return false;
  return typeof pkg.amount === "number" && Number.isFinite(pkg.amount);
}
