import { getBillerCatalogue, type BillerCatalogue, type CatalogueBiller } from "../billerCatalogue.js";
import { resolveStorefront } from "./resolve.js";
import type { BillCategoryKey, StorefrontProduct } from "./types.js";

export type CustomerCatalogue = BillerCatalogue & {
  display: "ok" | "unavailable";
  price: "ok" | "unavailable";
  priceSource: "provider" | "cache" | "none";
  category: { key: string; label: string; description: string | null; icon: string | null } | null;
};

function wirePackage(product: StorefrontProduct) {
  return {
    itemId: "",
    planName: product.publicId,
    label: product.displayName,
    displayName: product.displayName,
    amount: product.amount as number,
    isFeatured: product.isFeatured,
    purchasable: product.purchasable,
    unavailableReason: product.unavailableReason,
    managed: product.managed,
  };
}

export async function customerCatalogue(kind: BillCategoryKey): Promise<CustomerCatalogue | null> {
  const storefront = await resolveStorefront(kind);

  if (storefront.display === "unavailable") return null;

  const provider = await getBillerCatalogue(kind).catch(() => null);
  const providerBillerId = (publicId: string): string =>
    provider?.billers.find((b: CatalogueBiller) => b.id.toLowerCase() === publicId.toLowerCase())?.billerId ?? "";

  return {
    kind,
    source: storefront.priceSource === "none" ? "cache" : storefront.priceSource,
    fetchedAt: storefront.fetchedAt,
    billers: storefront.billers.map((biller) => ({
      billerId: providerBillerId(biller.publicId),
      id: biller.publicId,
      name: biller.displayName,
      packages: biller.products.filter((p) => p.amount !== null).map(wirePackage),
      amountIsUserEntered: biller.amountIsUserEntered,
      customerIdField: biller.customerIdLabel,
      description: biller.description,
      hint: biller.hint,
      customerIdLabel: biller.customerIdLabel,
      isFeatured: biller.isFeatured,
      managed: biller.managed,
      productsAll: biller.products.map((p) => ({
        planName: p.publicId,
        displayName: p.displayName,
        description: p.description,
        amount: p.amount,
        isFeatured: p.isFeatured,
        purchasable: p.purchasable,
        unavailableReason: p.unavailableReason,
      })),
    })) as unknown as BillerCatalogue["billers"],
    display: storefront.display,
    price: storefront.price,
    priceSource: storefront.priceSource,
    category: storefront.category,
  };
}
