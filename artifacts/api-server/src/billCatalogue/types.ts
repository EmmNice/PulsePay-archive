/**
 * The PulsePay bill catalogue — shared shapes.
 *
 * ## The boundary this module exists to hold
 *
 * PulsePay owns the storefront: which billers and packages exist, what they are called, how they are
 * ordered, whether they are visible, and which provider vends each one. The provider owns the LIVE
 * PRICE and the actual vend. Nothing in these types carries a price that PulsePay authored — every
 * `amount` below is a figure read from a provider at request time and is marked as such.
 *
 * ## Three kinds of "unavailable", deliberately not collapsed
 *
 * The reason for owning a catalogue at all is to stop a provider's catalogue outage emptying the
 * app. That only works if the three questions are answered separately:
 *
 *   • DISPLAY   — can we show the storefront? Ours. Answerable from our own database.
 *   • PRICE     — can we quote a figure? Theirs. Needs a live provider read.
 *   • VEND      — can we take the money? Needs a mapping AND a price AND a healthy provider.
 *
 * A screen that shows the bouquet list with "price unavailable, try again" is honest and useful. A
 * screen that shows nothing because a price lookup failed is the defect. A screen that shows a
 * guessed price is worse than both, which is why there is no code path that invents one.
 */

/** Matches `CatalogueKind` in billerCatalogue.ts and the `kind` parameter on the customer route. */
export type BillCategoryKey = "cable" | "electricity";

export type BillCatalogueAvailability = "ok" | "unavailable";

/**
 * Why a product cannot be bought right now, when it cannot.
 *
 * Customer-facing copy is derived from this, never the raw value — these are for logs, telemetry and
 * the admin screen.
 */
export type BillVendRefusal =
  /** PulsePay has no such biller, or it is archived. */
  | "UNKNOWN_BILLER"
  /** PulsePay has no such product under that biller, or it is archived. */
  | "UNKNOWN_PRODUCT"
  /** An operator switched it off. Distinct from unknown: this is intentional and reversible. */
  | "PRODUCT_DISABLED"
  /** The biller is switched off, so none of its products are for sale. */
  | "BILLER_DISABLED"
  /** No active provider mapping, so nothing knows how to address this at any provider. */
  | "NOT_MAPPED"
  /** The provider catalogue could not be read, so no price can be quoted. */
  | "PRICE_UNAVAILABLE"
  /** The provider no longer publishes this package at all. */
  | "PRODUCT_WITHDRAWN"
  /** The live price is not the price the customer was shown. */
  | "PRICE_CHANGED"
  /**
   * PulsePay has not set a retail price for this product, so it cannot be sold.
   *
   * Deliberately NOT collapsed into `PRICE_UNAVAILABLE`. That one means "the provider is down, try
   * again shortly" — a transient fault nobody needs to act on. This one means "an operator has not
   * priced this yet", which is permanent until somebody does something, and the somebody is us. A
   * support agent who cannot tell them apart will tell a customer to try again for ever.
   */
  | "RETAIL_PRICE_UNSET";

/** A package as the storefront presents it. `amount` is always the provider's live figure. */
export interface StorefrontProduct {
  /** WIRE-CRITICAL: the `planName` slug the purchase request carries. */
  publicId: string;
  /** What the customer reads. PulsePay's, when configured; otherwise the provider's. */
  displayName: string;
  description: string | null;
  isFeatured: boolean;
  /**
   * What the customer pays, in naira, or null when it cannot be sold.
   *
   * For a MANAGED product this is PulsePay's own retail price and nothing else — never a provider's
   * figure. For an unmanaged pass-through product there is no PulsePay price to quote, so it is
   * null and the product is not purchasable.
   *
   * Null is a first-class answer and must be rendered as "we cannot quote this right now", never
   * as 0 and never omitted — the existing `/api/bills/utility-fee` route already refuses to answer
   * `{fee: 0}` for the same reason.
   */
  amount: number | null;
  /** False when this cannot be bought right now, for any of the reasons in `unavailableReason`. */
  purchasable: boolean;
  unavailableReason: BillVendRefusal | null;
  /** True when PulsePay configured this product, false when it is passed through from the provider. */
  managed: boolean;
}

/** A biller as the storefront presents it. */
export interface StorefrontBiller {
  /** WIRE-CRITICAL: `DSTV` / `GOTV` / `Startimes` / a disco id. */
  publicId: string;
  displayName: string;
  description: string | null;
  hint: string | null;
  /** "Smartcard / IUC number", "Meter number" — so the client stops hardcoding it. */
  customerIdLabel: string | null;
  /** True when the customer types the amount (electricity) and there is no package list. */
  amountIsUserEntered: boolean;
  isFeatured: boolean;
  products: StorefrontProduct[];
  managed: boolean;
}

export interface StorefrontCategory {
  key: BillCategoryKey;
  label: string;
  description: string | null;
  icon: string | null;
}

/**
 * The storefront for one category.
 *
 * `billers` is safe to render whenever `display` is `ok`, regardless of `price`. That separation is
 * the entire point of the layer.
 */
export interface Storefront {
  category: StorefrontCategory | null;
  billers: StorefrontBiller[];
  display: BillCatalogueAvailability;
  price: BillCatalogueAvailability;
  /** Where the prices came from, for support: a live provider read or its persisted snapshot. */
  priceSource: "provider" | "cache" | "none";
  fetchedAt: string;
}

/** A resolved instruction to vend, with the provider's own identifiers and its live price. */
export interface VendPlan {
  ok: true;
  provider: string;
  /** The provider's biller identifier — 9PSB's `CW-DSTV`, VTpass's `dstv`. */
  providerBillerId: string | null;
  /** The provider's vend code for this package — 9PSB's `itemId`, VTpass's `variation_code`. */
  providerProductCode: string | null;
  /**
   * What the CUSTOMER is charged, in naira: PulsePay's retail price.
   *
   * Independent of which provider serves the vend. For electricity, where the customer names the
   * amount, this is that amount.
   */
  amount: number;
  /**
   * Each provider's OWN vend code for this product, keyed by provider name.
   *
   * The chain tries 9PSB then VTpass, and their codes are unrelated — our DStv Padi is
   * `ng_dstv_nltese36` at 9PSB and `dstv-padi` at VTpass. A single `providerProductCode` would hand
   * the fallback the primary's code, which is why cable could never fall back. The dispatcher scopes
   * each attempt to the right entry here.
   *
   * Empty for electricity, which has no package to name.
   */
  providerProductCodes: Record<string, string>;
  /**
   * What the vend is expected to COST PulsePay at this provider, in naira, when known.
   *
   * The provider's own catalogue figure. Recorded against the transaction so margin
   * (`amount - providerCost`) is visible per vend, and used to refuse a vend that would cost more
   * than was collected. Null when the provider does not publish a price for the product — which is
   * why it is not the basis of any customer-facing number.
   */
  providerCost: number | null;
  /** The label the provider publishes, for the receipt and the ledger note. */
  providerLabel: string | null;
  /** True when this came from a PulsePay mapping; false when it fell back to legacy resolution. */
  managed: boolean;
}

export interface VendRefused {
  ok: false;
  reason: BillVendRefusal;
  /** Safe to show a customer. States what happened without naming a provider or a code. */
  message: string;
  /** Present for PRICE_CHANGED, so a client can re-confirm at the new figure. */
  currentAmount?: number;
}

export type VendResolution = VendPlan | VendRefused;

/**
 * Customer-facing copy for each refusal.
 *
 * Held here rather than at the call sites so a refusal cannot acquire two different wordings, and so
 * none of them can leak a provider name, a biller id or a vend code — the customer's problem is
 * never "9PSB has no itemId for CW-DSTV".
 */
export const VEND_REFUSAL_MESSAGE: Record<BillVendRefusal, string> = {
  UNKNOWN_BILLER: "We do not offer that biller. Nothing has been charged.",
  UNKNOWN_PRODUCT: "We could not find that package. Nothing has been charged.",
  PRODUCT_DISABLED: "That package is not available at the moment. Nothing has been charged.",
  BILLER_DISABLED: "That biller is unavailable at the moment. Nothing has been charged.",
  NOT_MAPPED: "We cannot process that package just yet. Nothing has been charged.",
  PRICE_UNAVAILABLE:
    "We could not confirm the price of that package right now, so we have not taken any money. Please try again shortly.",
  PRODUCT_WITHDRAWN: "That package is no longer offered. Nothing has been charged.",
  PRICE_CHANGED:
    "The price of that package has changed. Please review the new amount and confirm again — nothing has been charged.",
  /* Says nothing about pricing internals, and does not invite a pointless retry. */
  RETAIL_PRICE_UNSET: "That package is not on sale at the moment. Nothing has been charged.",
};
