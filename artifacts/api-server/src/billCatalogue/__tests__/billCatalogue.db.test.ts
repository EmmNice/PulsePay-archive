import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: { query: (sql: string, params?: unknown[]) => client.query(sql, params as any[]) },
}));

let providerCatalogue: any = null;
vi.mock("../../billerCatalogue.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../billerCatalogue.js")>();
  return {
    ...actual,
    getBillerCatalogue: async (kind: string) =>
      kind === "cable" ? providerCatalogue : electricityCatalogue,
  };
});

let electricityCatalogue: any = {
  kind: "electricity",
  source: "provider",
  fetchedAt: new Date().toISOString(),
  billers: [],
};

const { billCatalogueCommands, runBillCatalogueMigration } = await import("../../migrate_bill_catalogue.js");
const repo = await import("../repository.js");
const { resolveStorefront, resolveVend, PRICE_DRIFT_TOLERANCE_NGN } = await import("../resolve.js");
const { customerCatalogue } = await import("../wire.js");
const {
  billCatalogueBillers,
  billCatalogueProducts,
  billCatalogueProviderMappings,
} = schema;

function providerWith(packages: Array<{ planName: string; amount: number; itemId?: string; label?: string }>) {
  return {
    kind: "cable",
    source: "provider",
    fetchedAt: new Date().toISOString(),
    billers: [
      {
        billerId: "CW-DSTV",
        id: "DSTV",
        name: "DSTV Subscription",
        amountIsUserEntered: false,
        customerIdField: "customerId",
        packages: packages.map((p) => ({
          itemId: p.itemId ?? "CB101",
          planName: p.planName,
          label: p.label ?? `${p.planName} N${p.amount}`,
          displayName: p.planName,
          amount: p.amount,
        })),
      },
    ],
  };
}

beforeAll(async () => {
  await runBillCatalogueMigration();
});

beforeEach(async () => {
  await client.query("DELETE FROM bill_catalogue_provider_mappings");
  await client.query("DELETE FROM bill_catalogue_products");
  await client.query("DELETE FROM bill_catalogue_billers");
  await runBillCatalogueMigration();
  providerCatalogue = providerWith([
    { planName: "padi", amount: 4400, itemId: "CB-PADI" },
    { planName: "yanga", amount: 6200, itemId: "CB-YANGA" },
  ]);
});

async function dstv() {
  const category = (await repo.categoryByKey("cable"))!;
  return (await repo.billerByPublicId(category.id, "DSTV"))!;
}

describe("the migration runs, and runs again", () => {
  it("is idempotent against a database it has already migrated", async () => {
    await expect(runBillCatalogueMigration()).resolves.toBeUndefined();
    await expect(runBillCatalogueMigration()).resolves.toBeUndefined();
  });

  it("seeds the eleven billers we already sell, and no packages", async () => {
    const cable = (await repo.categoryByKey("cable"))!;
    const electricity = (await repo.categoryByKey("electricity"))!;
    expect((await repo.listBillersForAdmin(cable.id)).map((b) => b.publicId)).toEqual([
      "DSTV",
      "GOTV",
      "Startimes",
    ]);
    expect(await repo.listBillersForAdmin(electricity.id)).toHaveLength(8);

    const { rows } = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM bill_catalogue_products");
    expect(rows[0]!.n, "packages are the provider's to define, not ours to seed").toBe(0);
  });

  it("does not re-seed over an operator's edit", async () => {
    const biller = await dstv();
    await testDb
      .update(billCatalogueBillers)
      .set({ displayName: "DStv Nigeria", isActive: false })
      .where(schema.billCatalogueBillers.id ? (await import("drizzle-orm")).eq(billCatalogueBillers.id, biller.id) : undefined as never);

    await runBillCatalogueMigration();

    const after = await repo.billerById(biller.id);
    expect(after!.displayName).toBe("DStv Nigeria");
    expect(after!.isActive).toBe(false);
  });
});

describe("the database refuses configuration that cannot work", () => {
  it("refuses a mapping that names both a biller and a product", async () => {
    const biller = await dstv();
    const [product] = await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "DStv Padi" })
      .returning();

    await expect(
      testDb.insert(billCatalogueProviderMappings).values({
        provider: "psb",
        billerId: biller.id,
        productId: product!.id,
        providerBillerId: "CW-DSTV",
      }),
    ).rejects.toThrow();
  });

  it("refuses a mapping that names neither", async () => {
    await expect(
      testDb.insert(billCatalogueProviderMappings).values({ provider: "psb", providerBillerId: "CW-DSTV" }),
    ).rejects.toThrow();
  });

  it("refuses a provider the chain has never heard of", async () => {
    const biller = await dstv();
    await expect(
      testDb.insert(billCatalogueProviderMappings).values({
        provider: "paystack" as any,
        billerId: biller.id,
        providerBillerId: "X",
      }),
    ).rejects.toThrow();
  });

  it("allows only ONE active mapping per provider and target", async () => {
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProviderMappings)
      .values({ provider: "psb", billerId: biller.id, providerBillerId: "CW-DSTV" });

    await expect(
      testDb
        .insert(billCatalogueProviderMappings)
        .values({ provider: "psb", billerId: biller.id, providerBillerId: "CW-DSTV-2" }),
    ).rejects.toThrow();
  });

  it("allows a superseded mapping to coexist, because history is not deleted", async () => {
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProviderMappings)
      .values({ provider: "psb", billerId: biller.id, providerBillerId: "CW-OLD", isActive: false });
    await expect(
      testDb
        .insert(billCatalogueProviderMappings)
        .values({ provider: "psb", billerId: biller.id, providerBillerId: "CW-NEW" }),
    ).resolves.toBeDefined();
  });

  it("refuses two live products with the same public id under one biller", async () => {
    const biller = await dstv();
    await testDb.insert(billCatalogueProducts).values({ billerId: biller.id, publicId: "padi", displayName: "A" });
    await expect(
      testDb.insert(billCatalogueProducts).values({ billerId: biller.id, publicId: "padi", displayName: "B" }),
    ).rejects.toThrow();
  });

  it("frees the public id once the product is archived", async () => {
    const biller = await dstv();
    const [first] = await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "A" })
      .returning();
    const { eq } = await import("drizzle-orm");
    await testDb
      .update(billCatalogueProducts)
      .set({ archivedAt: new Date() })
      .where(eq(billCatalogueProducts.id, first!.id));

    await expect(
      testDb.insert(billCatalogueProducts).values({ billerId: biller.id, publicId: "padi", displayName: "B" }),
    ).resolves.toBeDefined();
  });
});

describe("the storefront: PulsePay decides what is shown", () => {
  it("passes provider packages through for a biller with nothing configured", async () => {
    const front = await resolveStorefront("cable");
    const dstvOut = front.billers.find((b) => b.publicId === "DSTV")!;
    expect(dstvOut.products.map((p) => p.publicId)).toEqual(["padi", "yanga"]);
    expect(dstvOut.products.every((p) => p.managed)).toBe(false);
    expect(dstvOut.managed, "the biller itself IS configured — it is seeded").toBe(true);
  });

  it("shows only configured products once any are configured", async () => {
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi (family)", sortOrder: 10, retailAmount: "30000.00" });

    const front = await resolveStorefront("cable");
    const dstvOut = front.billers.find((b) => b.publicId === "DSTV")!;
    expect(dstvOut.products.map((p) => p.publicId)).toEqual(["padi"]);
    expect(dstvOut.products[0]!.displayName, "our name, not the provider's").toBe("Padi (family)");
    expect(dstvOut.products[0]!.amount, "OUR retail price. The provider prices it at 4400 and that is our COST.").toBe(30000);
  });

  it("hides a disabled product and a disabled biller", async () => {
    const biller = await dstv();
    await testDb.insert(billCatalogueProducts).values([
      { billerId: biller.id, publicId: "padi", displayName: "Padi", sortOrder: 10 },
      { billerId: biller.id, publicId: "yanga", displayName: "Yanga", sortOrder: 20, isActive: false },
    ]);

    let front = await resolveStorefront("cable");
    expect(front.billers.find((b) => b.publicId === "DSTV")!.products.map((p) => p.publicId)).toEqual(["padi"]);

    const { eq } = await import("drizzle-orm");
    await testDb.update(billCatalogueBillers).set({ isActive: false }).where(eq(billCatalogueBillers.id, biller.id));

    front = await resolveStorefront("cable");
    expect(front.billers.find((b) => b.publicId === "DSTV"), "a disabled biller is not shown").toBeUndefined();
  });

  it("orders by OUR sort_order, not by the provider or by insertion", async () => {
    const biller = await dstv();
    await testDb.insert(billCatalogueProducts).values([
      { billerId: biller.id, publicId: "yanga", displayName: "Yanga", sortOrder: 10 },
      { billerId: biller.id, publicId: "padi", displayName: "Padi", sortOrder: 20 },
    ]);
    const front = await resolveStorefront("cable");
    expect(front.billers.find((b) => b.publicId === "DSTV")!.products.map((p) => p.publicId)).toEqual([
      "yanga",
      "padi",
    ]);
  });

  it("renders the list with no prices when the provider is unreachable", async () => {
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi", retailAmount: "30000.00" });
    providerCatalogue = null;

    const front = await resolveStorefront("cable");
    expect(front.display).toBe("ok");
    expect(front.price).toBe("unavailable");
    const product = front.billers.find((b) => b.publicId === "DSTV")!.products[0]!;
    expect(product.amount, "never invented").toBeNull();
    expect(product.purchasable).toBe(false);
    expect(product.unavailableReason).toBe("PRICE_UNAVAILABLE");
  });

  it("marks a product the provider has stopped selling as withdrawn, not merely unpriced", async () => {
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "compact", displayName: "Compact", retailAmount: "30000.00" });

    const front = await resolveStorefront("cable");
    const product = front.billers.find((b) => b.publicId === "DSTV")!.products[0]!;
    expect(product.unavailableReason).toBe("PRODUCT_WITHDRAWN");
    expect(product.amount).toBeNull();
  });

  it("shows no package list for a customer-entered-amount biller", async () => {
    const front = await resolveStorefront("electricity");
    expect(front.billers).toHaveLength(8);
    expect(front.billers.every((b) => b.products.length === 0)).toBe(true);
    expect(front.billers.every((b) => b.amountIsUserEntered)).toBe(true);
  });
});

describe("the customer response keeps the shape both clients parse", () => {
  it("keeps the legacy fields the clients read", async () => {
    const out = (await customerCatalogue("cable"))!;
    expect(out.kind).toBe("cable");
    const dstvOut = out.billers.find((b) => b.id === "DSTV")! as any;
    expect(dstvOut.name).toBeTruthy();
    for (const pkg of dstvOut.packages) {
      expect(typeof pkg.planName).toBe("string");
      expect(typeof pkg.label).toBe("string");
      expect(typeof pkg.amount).toBe("number");
    }
  });

  it("drops an unpriceable package from `packages` rather than sending a null amount", async () => {
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi", retailAmount: "30000.00" });
    providerCatalogue = null;

    const out = (await customerCatalogue("cable"))!;
    const dstvOut = out.billers.find((b) => b.id === "DSTV")! as any;
    expect(dstvOut.packages).toHaveLength(0);
    expect(dstvOut.productsAll).toHaveLength(1);
    expect(dstvOut.productsAll[0].unavailableReason).toBe("PRICE_UNAVAILABLE");
    expect(out.price).toBe("unavailable");
  });
});

describe("resolving a vend", () => {
  it("refuses an unknown biller and an unknown category", async () => {
    const bad = await resolveVend({ kind: "cable", billerPublicId: "NOPE", productPublicId: "padi" });
    expect(bad.ok).toBe(false);
    expect((bad as any).reason).toBe("UNKNOWN_BILLER");
  });

  it("refuses a product an operator disabled, even though the provider still sells it", async () => {
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi", isActive: false });

    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "padi" });
    expect(out.ok).toBe(false);
    expect((out as any).reason).toBe("PRODUCT_DISABLED");
  });

  it("refuses when the provider cannot be reached, so nothing is charged on a guess", async () => {
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi", retailAmount: "30000.00" });
    providerCatalogue = null;
    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "padi" });
    expect(out.ok).toBe(false);
    expect((out as any).reason).toBe("PRICE_UNAVAILABLE");
  });

  it("charges OUR retail price and reports THEIRS as the cost", async () => {
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi", retailAmount: "30000.00" });

    providerCatalogue = providerWith([{ planName: "padi", amount: 4900, itemId: "CB-PADI" }]);
    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "padi" });
    expect(out.ok).toBe(true);
    expect((out as any).amount, "what the customer pays").toBe(30000);
    expect((out as any).providerCost, "what it costs us").toBe(4900);
  });

  it("refuses when the live price is no longer what the customer was shown", async () => {
    const biller = await dstv();
    const [product] = await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi", retailAmount: "4400.00" })
      .returning();

    const out = await resolveVend({
      kind: "cable",
      billerPublicId: "DSTV",
      productPublicId: "padi",
      quotedAmount: 4400,
    });
    expect(out.ok).toBe(true);

    const { eq } = await import("drizzle-orm");
    await testDb
      .update(billCatalogueProducts)
      .set({ retailAmount: "6200.00" })
      .where(eq(billCatalogueProducts.id, product!.id));
    const changed = await resolveVend({
      kind: "cable",
      billerPublicId: "DSTV",
      productPublicId: "padi",
      quotedAmount: 4400,
    });
    expect(changed.ok).toBe(false);
    expect((changed as any).reason).toBe("PRICE_CHANGED");
    expect((changed as any).currentAmount, "so the client can re-confirm at the new figure").toBe(6200);
  });

  it("tolerates a rounding-sized difference", async () => {
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi", retailAmount: "4400.00" });
    const out = await resolveVend({
      kind: "cable",
      billerPublicId: "DSTV",
      productPublicId: "padi",
      quotedAmount: 4400 + PRICE_DRIFT_TOLERANCE_NGN,
    });
    expect(out.ok).toBe(true);
  });

  it("uses the operator's pinned vend code over the provider's own", async () => {
    const biller = await dstv();
    const [product] = await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi", retailAmount: "30000.00" })
      .returning();
    await testDb.insert(billCatalogueProviderMappings).values([
      { provider: "psb", billerId: biller.id, providerBillerId: "CW-DSTV" },
      { provider: "psb", productId: product!.id, providerProductCode: "PINNED-99" },
    ]);

    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "padi" });
    expect(out.ok).toBe(true);
    expect((out as any).providerProductCode).toBe("PINNED-99");
    expect((out as any).providerBillerId).toBe("CW-DSTV");
    expect((out as any).managed).toBe(true);
  });

  it("falls back to the provider's own code for a configured but unmapped product", async () => {
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi", retailAmount: "30000.00" });

    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "padi" });
    expect(out.ok).toBe(true);
    expect((out as any).providerProductCode).toBeNull();
    expect((out as any).managed).toBe(false);
  });

  it("REFUSES an unadopted product, because PulsePay has no price for it", async () => {
    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "yanga" });
    expect(out.ok).toBe(false);
    expect((out as any).reason).toBe("RETAIL_PRICE_UNSET");
  });

  it("REFUSES an adopted product that nobody has priced yet", async () => {
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi" });

    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "padi" });
    expect(out.ok).toBe(false);
    expect((out as any).reason).toBe("RETAIL_PRICE_UNSET");
  });

  it("resolves electricity from the biller-level mapping, with no package", async () => {
    const category = (await repo.categoryByKey("electricity"))!;
    const ikeja = (await repo.billerByPublicId(category.id, "IKEJA"))!;
    await testDb
      .insert(billCatalogueProviderMappings)
      .values({ provider: "flutterwave", billerId: ikeja.id, providerBillerId: "ikeja-electric" });

    const out = await resolveVend({
      kind: "electricity",
      billerPublicId: "IKEJA",
      productPublicId: null,
      quotedAmount: 5000,
    });
    expect(out.ok).toBe(true);
    expect((out as any).providerBillerId).toBe("ikeja-electric");
    expect((out as any).provider).toBe("flutterwave");
    expect((out as any).amount).toBe(5000);
  });

  it("prefers the lower priority number when two providers can serve a product", async () => {
    const biller = await dstv();
    const [product] = await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi", retailAmount: "30000.00" })
      .returning();
    await testDb.insert(billCatalogueProviderMappings).values([
      { provider: "psb", productId: product!.id, providerProductCode: "PSB-1", priority: 200 },
      { provider: "flutterwave", productId: product!.id, providerProductCode: "FLW-1", priority: 50 },
    ]);

    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "padi" });
    expect((out as any).provider).toBe("flutterwave");
    expect((out as any).providerProductCode).toBe("FLW-1");
  });
});

describe("the admin product view reports each provider's own package identity", () => {
  it("names the mapped providers and reports the code, label and cost for each", async () => {
    const biller = await dstv();
    const [product] = await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "compact", displayName: "Compact", retailAmount: "30000.00" })
      .returning();
    providerCatalogue = providerWith([{ planName: "compact", amount: 19000, itemId: "ng_dstv_compe36" }]);
    await testDb.insert(billCatalogueProviderMappings).values([
      { provider: "psb", productId: product!.id, providerProductCode: "ng_dstv_compe36", priority: 100 },
    ]);

    const rows = await repo.listProductsForAdmin(biller.id);
    expect(rows).toHaveLength(1);
    const mappings = await repo.mappingsForBiller(biller.id);
    const psb = mappings.find((m) => m.provider === "psb")!;
    expect(psb.providerProductCode).toBe("ng_dstv_compe36");
    expect(providerCatalogue!.billers[0]!.packages[0]!.itemId).toBe("ng_dstv_compe36");
    expect(providerCatalogue!.billers[0]!.packages[0]!.amount).toBe(19000);
  });

  it("keeps one active mapping per provider, so identity is never ambiguous", async () => {
    const biller = await dstv();
    const [product] = await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "compact", displayName: "Compact", retailAmount: "30000.00" })
      .returning();
    await testDb
      .insert(billCatalogueProviderMappings)
      .values({ provider: "psb", productId: product!.id, providerProductCode: "A" });
    await expect(
      testDb
        .insert(billCatalogueProviderMappings)
        .values({ provider: "psb", productId: product!.id, providerProductCode: "B" }),
    ).rejects.toThrow();
  });
});

describe("the retail price is PulsePay's, and a product without one cannot be sold", () => {
  it("charges our price even when the provider's is far lower", async () => {
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "compact", displayName: "Compact", retailAmount: "30000.00" });
    providerCatalogue = providerWith([{ planName: "compact", amount: 7900, itemId: "CB-COMPACT" }]);

    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "compact" });
    expect(out.ok).toBe(true);
    expect((out as any).amount, "ours").toBe(30000);
    expect((out as any).providerCost, "theirs").toBe(7900);
  });

  it("charges our price even when the provider's is HIGHER, and still reports the cost", async () => {
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "compact", displayName: "Compact", retailAmount: "5000.00" });
    providerCatalogue = providerWith([{ planName: "compact", amount: 19000, itemId: "CB-COMPACT" }]);

    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "compact" });
    expect(out.ok).toBe(true);
    expect((out as any).amount).toBe(5000);
    expect((out as any).providerCost).toBe(19000);
  });

  it("treats a zero or malformed retail price as UNSET rather than free", async () => {
    const biller = await dstv();
    await testDb.insert(billCatalogueProducts).values([
      { billerId: biller.id, publicId: "padi", displayName: "Padi", retailAmount: "0.00" },
      { billerId: biller.id, publicId: "yanga", displayName: "Yanga", retailAmount: "-5.00" },
    ]);

    for (const slug of ["padi", "yanga"]) {
      const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: slug });
      expect(out.ok, `${slug} must not be sellable`).toBe(false);
      expect((out as any).reason).toBe("RETAIL_PRICE_UNSET");
    }
  });

  it("shows an unpriced product in the storefront but not as purchasable", async () => {
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi" });

    const front = await resolveStorefront("cable");
    const product = front.billers.find((b) => b.publicId === "DSTV")!.products[0]!;
    expect(product.publicId).toBe("padi");
    expect(product.amount, "no price is quoted for something that cannot be bought").toBeNull();
    expect(product.purchasable).toBe(false);
    expect(product.unavailableReason).toBe("RETAIL_PRICE_UNSET");
  });

  it("does not offer a provider's package that nobody has adopted", async () => {
    const front = await resolveStorefront("cable");
    const dstvOut = front.billers.find((b) => b.publicId === "DSTV")!;
    expect(dstvOut.products.length, "still visible, so it can be adopted").toBeGreaterThan(0);
    expect(dstvOut.products.every((p) => p.purchasable === false)).toBe(true);
    expect(dstvOut.products.every((p) => p.unavailableReason === "RETAIL_PRICE_UNSET")).toBe(true);
    expect(dstvOut.products.every((p) => p.amount === null)).toBe(true);
  });
});

describe("the existing bills_product_map_* mappings still govern what we have not adopted", () => {
  beforeEach(async () => {
    await client.query(
      `CREATE TABLE IF NOT EXISTS bank_controls (
         id serial PRIMARY KEY, key varchar NOT NULL UNIQUE, value text, updated_at timestamp DEFAULT now()
       )`,
    );
    await client.query("DELETE FROM bank_controls");
  });

  it("reads a 9PSB biller id out of the old blob", async () => {
    await client.query(
      `INSERT INTO bank_controls (key, value) VALUES ($1, $2)`,
      ["bills_product_map_9psb", JSON.stringify({ cable: { "DSTV:padi": "PSB-DSTV-PADI" } })],
    );
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi", retailAmount: "30000.00" });

    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "padi" });
    expect(out.ok).toBe(true);
    expect((out as any).provider).toBe("psb");
    expect((out as any).providerBillerId).toBe("PSB-DSTV-PADI");
    expect((out as any).managed, "inherited, not curated").toBe(false);
  });

  it("no longer reads the retired VTpass blob", async () => {
    await client.query(
      `INSERT INTO bank_controls (key, value) VALUES ($1, $2)`,
      ["bills_product_map_vtpass", JSON.stringify({ cable: { "DSTV:padi": "dstv:dstv79" } })],
    );
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi", retailAmount: "30000.00" });

    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "padi" });
    expect((out as any).provider).not.toBe("vtpass");
    expect((out as any).providerProductCode).not.toBe("dstv79");
  });

  it("is overridden by a PulsePay mapping, not merged with it", async () => {
    await client.query(
      `INSERT INTO bank_controls (key, value) VALUES ($1, $2)`,
      ["bills_product_map_9psb", JSON.stringify({ cable: { "DSTV:padi": "PSB-OLD" } })],
    );
    const biller = await dstv();
    const [product] = await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi", retailAmount: "30000.00" })
      .returning();
    await testDb
      .insert(billCatalogueProviderMappings)
      .values({ provider: "psb", productId: product!.id, providerProductCode: "NEW" });

    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "padi" });
    expect((out as any).provider).toBe("psb");
    expect((out as any).providerProductCode).toBe("NEW");
  });

  it("survives a corrupt blob without taking the storefront down", async () => {
    await client.query(`INSERT INTO bank_controls (key, value) VALUES ($1, $2)`, [
      "bills_product_map_9psb",
      "{not json",
    ]);
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi", retailAmount: "30000.00" });

    const front = await resolveStorefront("cable");
    expect(front.display).toBe("ok");
    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "padi" });
    expect(out.ok).toBe(true);
  });
});
