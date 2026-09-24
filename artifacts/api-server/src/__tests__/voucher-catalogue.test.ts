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
    expect(scrubVendorName("SureGifts - Generic")).toBe("Generic");
    expect(scrubVendorName("Generic by SureGifts")).toBe("Generic by");
  });

  it("DROPS a product whose entire name is the vendor", () => {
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
    const p = toSellableProduct(NGN_CARD)!;
    expect(p).not.toHaveProperty("redemptionDetails");
    expect(JSON.stringify(p)).not.toMatch(/suregifts/i);
  });
});

describe("only naira products are sellable", () => {
  it("drops a USD product", () => {
    expect(toSellableProduct({ ...NGN_CARD, code: "SGF_USD", currency: "USD" })).toBeNull();
  });

  it("drops a product with no currency at all", () => {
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
    serve([{ ...NGN_CARD, code: "SGF_USD", currency: "USD" }]);
    const r = await resolveVoucherPurchase("SGF_USD", 100);
    expect(r.ok).toBe(false);
  });
});

function resetVoucherCatalogueCacheTTL() {
  vi.setSystemTime(new Date(Date.now() + 60 * 60_000));
}
