/**
 * The catalogue: the white-label scrub, the currency filter, and the cache.
 *
 * ## Why the scrub is tested here and not by the vendor-name guard
 *
 * `no-vendor-names-in-ui.test.ts` scans SOURCE for banned vendor names. It cannot see a name that
 * arrives at RUNTIME, so a product called "SureGifts Generic Voucher" would sail past it and render on a
 * customer's screen with the guard still green. The catalogue is the only place provider-authored text
 * enters the product, which makes this the runtime half of the same rule.
 *
 * ## Why the currency filter is a money test, not a display test
 *
 * The provider's catalogue carries USD and GHS products beside the naira ones. Listing a USD card in a
 * naira app invites a ₦5,000 debit against a $5,000 voucher — a 1,500× loss out of our own float. The
 * filter here is the first of two defences; the second is the currency check inside
 * `isAmountAllowedForProduct`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  scrubVendorName,
  toSellableProduct,
  sellableVoucherProducts,
  resolveVoucherPurchase,
  resetVoucherCatalogueCache,
} = await import("../vouchers/catalogue");

const realFetch = globalThis.fetch;

/** Serve a fixed product list as a single short page. */
function serve(products: unknown[], onCall?: () => void) {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    onCall?.();
    return {
      status: 200,
      text: async () => JSON.stringify({ data: products, statusCode: "00", message: "Successful" }),
    };
  }) as any;
  return () => calls;
}

const NGN_CARD = {
  code: "SGF_4",
  name: "Shoprite",
  description: "Groceries and household",
  currency: "NGN",
  imageUrl: "https://example.com/shoprite.png",
  minValue: 1000,
  maxValue: 100000,
  denominations: [1000, 5000],
  categories: ["Groceries"],
  stores: ["Shoprite Ikeja"],
  redemptionDetails: ["Visit suregifts.com.ng and enter your code"],
};

beforeEach(() => {
  resetVoucherCatalogueCache();
  process.env.SUREGIFTS_PUBLIC_KEY = "pk_test_x";
  process.env.SUREGIFTS_SECRET_KEY = "sk_test_x";
});

afterEach(() => {
  globalThis.fetch = realFetch;
  resetVoucherCatalogueCache();
  delete process.env.SUREGIFTS_PUBLIC_KEY;
  delete process.env.SUREGIFTS_SECRET_KEY;
});

describe("the provider's name cannot reach a customer", () => {
  it.each([
    ["SureGifts Generic Voucher", "Generic Voucher"],
    ["Sure Gifts Gift Card", "Gift Card"],
    ["suregifts.com.ng credit", "credit"],
    ["Shoprite", "Shoprite"],
  ])("scrubs %s", (input, expected) => {
    expect(scrubVendorName(input)).toBe(expected);
  });

  it("collapses the whitespace and punctuation the removal leaves behind", () => {
    // "SureGifts - Generic" would otherwise scrub to " - Generic", which reads like a broken string.
    expect(scrubVendorName("SureGifts - Generic")).toBe("Generic");
    expect(scrubVendorName("Generic by SureGifts")).toBe("Generic by");
  });

  it("DROPS a product whose entire name is the vendor", () => {
    /*
     * "SureGifts" scrubs to nothing. Showing it with a blank label — or inventing one — would sell a
     * customer something we cannot name on a receipt, so it is dropped instead.
     */
    expect(toSellableProduct({ ...NGN_CARD, name: "SureGifts" })).toBeNull();
    expect(toSellableProduct({ ...NGN_CARD, name: "  Sure Gifts  " })).toBeNull();
  });

  it("scrubs the description and the store list too", () => {
    const p = toSellableProduct({
      ...NGN_CARD,
      description: "Spend your SureGifts credit anywhere",
      stores: ["SureGifts Partner Store", "Shoprite Ikeja"],
    })!;
    expect(p.description).not.toMatch(/suregifts/i);
    expect(p.stores.join(" ")).not.toMatch(/suregifts/i);
  });

  it("does not forward redemptionDetails at all", () => {
    /*
     * Deliberate omission rather than a scrub. The text is prose built around the provider's own
     * platform and website; removing the brand leaves instructions that are WRONG rather than merely
     * anonymous, and wrong redemption instructions on a bearer instrument are worse than none.
     */
    const p = toSellableProduct(NGN_CARD)!;
    expect(p).not.toHaveProperty("redemptionDetails");
    expect(JSON.stringify(p)).not.toMatch(/suregifts/i);
  });
});

describe("only naira products are sellable", () => {
  it("drops a USD product", () => {
    // ₦5,000 against a USD card orders a $5,000 voucher out of our float.
    expect(toSellableProduct({ ...NGN_CARD, code: "SGF_USD", currency: "USD" })).toBeNull();
  });

  it("drops a product with no currency at all", () => {
    // Unknown currency is not an invitation to assume naira.
    expect(toSellableProduct({ ...NGN_CARD, currency: null })).toBeNull();
  });

  it("drops a product with no code, because nothing can be ordered against it", () => {
    expect(toSellableProduct({ ...NGN_CARD, code: "" })).toBeNull();
  });

  it("rejects a non-https image url rather than rendering mixed content", () => {
    const p = toSellableProduct({ ...NGN_CARD, imageUrl: "http://example.com/x.png" })!;
    expect(p.imageUrl).toBeNull();
  });
});

describe("the cache", () => {
  it("fetches once and serves the same snapshot", async () => {
    const calls = serve([NGN_CARD]);
    await sellableVoucherProducts();
    await sellableVoucherProducts();
    expect(calls()).toBe(1);
  });

  it("collapses concurrent cold reads into ONE provider fetch", async () => {
    /*
     * Without a shared in-flight promise, the first page view after a TTL expiry fans every
     * simultaneous request into its own multi-page fetch — a thundering herd against a rate-limited
     * provider, caused by a cache working as designed.
     */
    const calls = serve([NGN_CARD]);
    await Promise.all([
      sellableVoucherProducts(),
      sellableVoucherProducts(),
      sellableVoucherProducts(),
      sellableVoucherProducts(),
    ]);
    expect(calls()).toBe(1);
  });

  it("serves a stale snapshot rather than nothing when a refresh fails", async () => {
    /*
     * A slightly old catalogue beats an empty screen. The worst case is a delisted product that fails
     * at order time with 27/28 — classified NO_ATTEMPT, which refunds automatically.
     */
    serve([NGN_CARD]);
    const first = await sellableVoucherProducts();
    expect(first.products).toHaveLength(1);

    resetVoucherCatalogueCacheTTL();
    globalThis.fetch = (async () => {
      throw new Error("provider down");
    }) as any;

    const second = await sellableVoucherProducts().catch(() => null);
    expect(second?.products).toHaveLength(1);
  });

  it("throws when there is no cache and the provider is unreachable", async () => {
    // Nothing to serve and no stale fallback. The route turns this into a 503.
    globalThis.fetch = (async () => {
      throw new Error("provider down");
    }) as any;
    await expect(sellableVoucherProducts()).rejects.toThrow();
  });

  it("sorts by name so the list is stable between refreshes", async () => {
    serve([
      { ...NGN_CARD, code: "B", name: "Zenith Mall" },
      { ...NGN_CARD, code: "A", name: "Ada Stores" },
    ]);
    const { products } = await sellableVoucherProducts();
    expect(products.map((p) => p.name)).toEqual(["Ada Stores", "Zenith Mall"]);
  });
});

describe("resolving a purchase validates the amount against the SAME snapshot", () => {
  it("accepts a listed denomination", async () => {
    serve([NGN_CARD]);
    const r = await resolveVoucherPurchase("SGF_4", 5000);
    expect(r.ok).toBe(true);
  });

  it("accepts a value inside the range", async () => {
    serve([NGN_CARD]);
    expect((await resolveVoucherPurchase("SGF_4", 2500)).ok).toBe(true);
  });

  it("refuses an amount outside the range BEFORE any debit", async () => {
    /*
     * The whole point of resolving before debiting: this would come back as statusCode 10 after the
     * wallet had already been charged, and the customer would watch a purchase fail and reverse.
     */
    serve([NGN_CARD]);
    const r = await resolveVoucherPurchase("SGF_4", 250_000);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.code).toBe("AMOUNT_NOT_ALLOWED");
  });

  it("refuses an unknown product", async () => {
    serve([NGN_CARD]);
    const r = await resolveVoucherPurchase("NOPE", 5000);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.code).toBe("PRODUCT_NOT_FOUND");
  });

  it("refuses a product that was filtered out of the catalogue", async () => {
    /*
     * A USD product is not merely hidden — it must be unbuyable. A client that knows the code must not
     * be able to order it by posting the code directly.
     */
    serve([{ ...NGN_CARD, code: "SGF_USD", currency: "USD" }]);
    const r = await resolveVoucherPurchase("SGF_USD", 100);
    expect(r.ok).toBe(false);
  });
});

/** Force the next read to miss the TTL without clearing the stale snapshot. */
function resetVoucherCatalogueCacheTTL() {
  vi.setSystemTime(new Date(Date.now() + 60 * 60_000));
}
