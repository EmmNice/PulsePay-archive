export type BillCategoryKey = "cable" | "electricity";

export type BillCatalogueAvailability = "ok" | "unavailable";

export type BillVendRefusal =
  | "UNKNOWN_BILLER"
  | "UNKNOWN_PRODUCT"
  | "PRODUCT_DISABLED"
  | "BILLER_DISABLED"
  | "NOT_MAPPED"
  | "PRICE_UNAVAILABLE"
  | "PRODUCT_WITHDRAWN"
  | "PRICE_CHANGED"
  | "RETAIL_PRICE_UNSET";

export interface StorefrontProduct {
  publicId: string;
  displayName: string;
  description: string | null;
  isFeatured: boolean;
  amount: number | null;
  purchasable: boolean;
  unavailableReason: BillVendRefusal | null;
  managed: boolean;
}

export interface StorefrontBiller {
  publicId: string;
  displayName: string;
  description: string | null;
  hint: string | null;
  customerIdLabel: string | null;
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

export interface Storefront {
  category: StorefrontCategory | null;
  billers: StorefrontBiller[];
  display: BillCatalogueAvailability;
  price: BillCatalogueAvailability;
  priceSource: "provider" | "cache" | "none";
  fetchedAt: string;
}

export interface VendPlan {
  ok: true;
  provider: string;
  providerBillerId: string | null;
  providerProductCode: string | null;
  amount: number;
  providerProductCodes: Record<string, string>;
  providerCost: number | null;
  providerLabel: string | null;
  managed: boolean;
}

export interface VendRefused {
  ok: false;
  reason: BillVendRefusal;
  message: string;
  currentAmount?: number;
}

export type VendResolution = VendPlan | VendRefused;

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
  RETAIL_PRICE_UNSET: "That package is not on sale at the moment. Nothing has been charged.",
};
