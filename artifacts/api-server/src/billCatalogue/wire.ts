/**
 * The storefront, expressed in the shape the existing clients already parse.
 *
 * ## Why an adapter instead of a new response shape
 *
 * `GET /api/bills/catalogue` has two live consumers with their own copies of its types — mobile's
 * `hooks/useBillerCatalogue.ts` and web's `pages/CableTV.tsx`, whose interface is narrower than the
 * server's. Changing the response would mean shipping a mobile OTA and a web deploy in lockstep with
 * this, and any customer on an older bundle would get a broken package list in the gap.
 *
 * So the wire shape is unchanged and every new field is ADDITIVE. Both clients keep working with no
 * release, and a future one can read `isFeatured`, `purchasable` and the availability triplet without
 * a second endpoint.
 *
 * ## The one deliberate omission
 *
 * A package whose live price could not be read is DROPPED from `packages` rather than sent with
 * `amount: null`. The old field is typed `number` on both clients and both render it directly —
 * `p.amount.toLocaleString()` — so a null would print "null" next to a bouquet name, or crash.
 *
 * Dropping it is safe because the resulting empty list is a state both clients already handle
 * properly: mobile shows "We couldn't load the package list." with a Try again button, web sets
 * `catalogueUnavailable`. An honest empty list beats a fabricated figure, and inventing a price is
 * the one thing this architecture must never do.
 *
 * `productsAll` carries the full set including unpriceable ones, so a newer client can render
 * "price unavailable" per row instead of a bare empty state.
 */
import { getBillerCatalogue, type BillerCatalogue, type CatalogueBiller } from "../billerCatalogue.js";
import { resolveStorefront } from "./resolve.js";
import type { BillCategoryKey, StorefrontProduct } from "./types.js";

/** The legacy shape, plus additive fields. */
export type CustomerCatalogue = BillerCatalogue & {
  /** Can we render the storefront at all? `unavailable` means the route should 503. */
  display: "ok" | "unavailable";
  /** Can we quote prices? `unavailable` is renderable — the list is there, the figures are not. */
  price: "ok" | "unavailable";
  priceSource: "provider" | "cache" | "none";
  category: { key: string; label: string; description: string | null; icon: string | null } | null;
};

function wirePackage(product: StorefrontProduct) {
  return {
    /*
     * `itemId` is the provider's vend code. Present in the legacy shape and, per the client audit,
     * carried in both clients' types and sent by neither — the vend path re-derives it. Kept for
     * shape compatibility and deliberately not populated from our mapping: a customer response is
     * not where a provider's internal code belongs.
     */
    itemId: "",
    planName: product.publicId,
    /*
     * `label` is the verbatim provider string in the legacy shape and `displayName` is the
     * price-stripped one. Both are set to PulsePay's name when a product is managed, because that
     * IS the label then — the clients fall back displayName → label → planName, so setting one and
     * not the other would show the provider's wording on whichever client read the other field.
     */
    label: product.displayName,
    displayName: product.displayName,
    amount: product.amount as number,
    // ── Additive ──
    isFeatured: product.isFeatured,
    purchasable: product.purchasable,
    unavailableReason: product.unavailableReason,
    managed: product.managed,
  };
}

/**
 * The customer-facing catalogue for a category, or null when it cannot be rendered at all.
 *
 * Null maps to the route's existing 503 `CATALOGUE_UNAVAILABLE`, so the failure the clients already
 * handle is unchanged.
 */
export async function customerCatalogue(kind: BillCategoryKey): Promise<CustomerCatalogue | null> {
  const storefront = await resolveStorefront(kind);

  /*
   * Nothing to show. Distinct from "prices are missing": if our catalogue is unreadable AND the
   * provider is unreachable there is no list, and pretending otherwise would put an empty screen in
   * front of the customer with no explanation.
   */
  if (storefront.display === "unavailable") return null;

  /*
   * The provider biller ids, for the legacy `billerId` field only.
   *
   * Read from the provider catalogue rather than from our mappings on purpose: this field predates
   * the catalogue, no client uses it, and populating it from a PulsePay mapping would put an
   * operator-configured provider identifier into a customer response for no reader.
   */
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
      // ── Additive ──
      description: biller.description,
      hint: biller.hint,
      customerIdLabel: biller.customerIdLabel,
      isFeatured: biller.isFeatured,
      managed: biller.managed,
      /** Every product, including ones with no quotable price. See the module docblock. */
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
