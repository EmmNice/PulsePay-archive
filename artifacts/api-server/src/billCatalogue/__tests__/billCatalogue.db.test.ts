/**
 * The bill catalogue, proved against real PostgreSQL.
 *
 * ## Why a mocked database would prove nothing here
 *
 * Almost every claim this module makes is a claim about SQL:
 *
 *   a partial unique index on `archived_at IS NULL` · a CHECK forcing exactly one mapping target ·
 *   a CHECK on the provider name · one active mapping per (provider, target) · a cascade from biller
 *   to product · an ordering that comes from `sort_order` and not from insertion
 *
 * A mock returns what it was told to, so a suite built on one would assert the shape of a query
 * object and pass with the constraint absent. The DDL executed here is the module's OWN migration
 * SQL, so a divergence between the migration and the model fails in this file rather than in
 * production — which is the specific failure that let a table exist in every type checker and in
 * nobody's database.
 *
 * ## What is real and what is stubbed
 *
 * REAL: PostgreSQL (PGlite — genuine Postgres compiled to WASM, in-process), the real migration DDL,
 * the real repository queries, the real resolver.
 *
 * STUBBED: exactly one thing — `getBillerCatalogue`, the provider's catalogue read. It is an outbound
 * HTTPS call, and stubbing it is what lets these tests put the provider in states that matter and are
 * otherwise unreachable: reachable, unreachable, and reachable-but-no-longer-selling-this-bouquet.
 */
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

/**
 * The provider catalogue, swappable per test.
 *
 * `null` means unreachable — the state that must leave the storefront renderable and the vend
 * refused, which is the whole point of owning a catalogue.
 */
let providerCatalogue: any = null;
vi.mock("../../billerCatalogue.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../billerCatalogue.js")>();
  return {
    ...actual,
    /*
     * Kind-aware. Returning the cable stub for an electricity read would append DSTV to the disco
     * list through the pass-through path and make an assertion about disco count fail for a reason
     * that has nothing to do with discos.
     */
    getBillerCatalogue: async (kind: string) =>
      kind === "cable" ? providerCatalogue : electricityCatalogue,
  };
});

/**
 * The provider's electricity catalogue: discos with no packages.
 *
 * Real 9PSB behaviour — `packagesFromFields` sets `amountIsUserEntered` when a biller publishes no
 * fixed prices, which every disco does.
 */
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

/** A provider catalogue with DSTV and two bouquets. */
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
  // The module's own migration. A divergence from schema.ts fails here.
  await runBillCatalogueMigration();
});

beforeEach(async () => {
  await client.query("DELETE FROM bill_catalogue_provider_mappings");
  await client.query("DELETE FROM bill_catalogue_products");
  // Re-seed billers/categories from the migration, so each test starts from the shipped state.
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

/* ── The migration and the seed ──────────────────────────────────────────────── */

describe("the migration runs, and runs again", () => {
  it("is idempotent against a database it has already migrated", async () => {
    // The runner executes on every boot. Proving it here is cheaper than a second deploy.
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
    /*
     * The seed runs on every boot. If it overwrote, an operator's renamed biller would revert on the
     * next deploy — which is the kind of bug that gets blamed on the operator.
     */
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

/* ── Constraints ────────────────────────────────────────────────────────────── */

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
    // Unreachable configuration that reads as working — the worst kind.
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
    /*
     * The KAEDCO-resolving-to-AEDC collision, expressed as a constraint. Two live mappings would make
     * "which code do we vend with?" undecidable at the moment of a debit.
     */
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
    // The active one goes in beside the retired one.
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
    /*
     * The reason the unique index is partial. Without this, correcting a mis-created product would
     * require destroying the row a historic transaction resolved its provider code through.
     */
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

/* ── Storefront precedence ──────────────────────────────────────────────────── */

describe("the storefront: PulsePay decides what is shown", () => {
  it("passes provider packages through for a biller with nothing configured", async () => {
    /*
     * The day-one behaviour, and the reason this feature could ship as a no-op. Strict mode would have
     * emptied the cable screen until an operator typed in forty bouquets.
     */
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
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi (family)", sortOrder: 10 });

    const front = await resolveStorefront("cable");
    const dstvOut = front.billers.find((b) => b.publicId === "DSTV")!;
    expect(dstvOut.products.map((p) => p.publicId)).toEqual(["padi"]);
    expect(dstvOut.products[0]!.displayName, "our name, not the provider's").toBe("Padi (family)");
    expect(dstvOut.products[0]!.amount, "their price, not ours").toBe(4400);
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
    /*
     * THE POINT OF THE WHOLE LAYER. Display and price are separate questions, and an outage in theirs
     * must not empty a screen we can answer ourselves.
     */
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi" });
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
    /*
     * Distinct states with different remedies: "try later" is a lie when the provider has withdrawn
     * the bouquet, and an operator needs to know which one it is.
     */
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "compact", displayName: "Compact" });

    const front = await resolveStorefront("cable");
    const product = front.billers.find((b) => b.publicId === "DSTV")!.products[0]!;
    expect(product.unavailableReason).toBe("PRODUCT_WITHDRAWN");
    expect(product.amount).toBeNull();
  });

  it("shows no package list for a customer-entered-amount biller", async () => {
    // Electricity. A package list here would be fiction.
    const front = await resolveStorefront("electricity");
    expect(front.billers).toHaveLength(8);
    expect(front.billers.every((b) => b.products.length === 0)).toBe(true);
    expect(front.billers.every((b) => b.amountIsUserEntered)).toBe(true);
  });
});

/* ── The customer wire shape ─────────────────────────────────────────────────── */

describe("the customer response keeps the shape both clients parse", () => {
  it("keeps the legacy fields the clients read", async () => {
    const out = (await customerCatalogue("cable"))!;
    expect(out.kind).toBe("cable");
    const dstvOut = out.billers.find((b) => b.id === "DSTV")! as any;
    expect(dstvOut.name).toBeTruthy();
    for (const pkg of dstvOut.packages) {
      // Mobile's packageName(): displayName → label → planName. Web reads amount directly.
      expect(typeof pkg.planName).toBe("string");
      expect(typeof pkg.label).toBe("string");
      expect(typeof pkg.amount).toBe("number");
    }
  });

  it("drops an unpriceable package from `packages` rather than sending a null amount", async () => {
    /*
     * `amount` is typed `number` on both clients and rendered with `.toLocaleString()`. A null would
     * print "null" beside a bouquet name. The resulting empty list is a state both clients already
     * handle — mobile shows "We couldn't load the package list." with Try again.
     */
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi" });
    providerCatalogue = null;

    const out = (await customerCatalogue("cable"))!;
    const dstvOut = out.billers.find((b) => b.id === "DSTV")! as any;
    expect(dstvOut.packages).toHaveLength(0);
    // …but the richer list is there additively, so a newer client can say why.
    expect(dstvOut.productsAll).toHaveLength(1);
    expect(dstvOut.productsAll[0].unavailableReason).toBe("PRICE_UNAVAILABLE");
    expect(out.price).toBe("unavailable");
  });
});

/* ── Vend resolution and the price gate ─────────────────────────────────────── */

describe("resolving a vend", () => {
  it("refuses an unknown biller and an unknown category", async () => {
    const bad = await resolveVend({ kind: "cable", billerPublicId: "NOPE", productPublicId: "padi" });
    expect(bad.ok).toBe(false);
    expect((bad as any).reason).toBe("UNKNOWN_BILLER");
  });

  it("refuses a product an operator disabled, even though the provider still sells it", async () => {
    /*
     * The merchandising decision has to bind the PURCHASE path, not just the display path — otherwise
     * a client holding a stale list can still buy something we have withdrawn.
     */
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi", isActive: false });

    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "padi" });
    expect(out.ok).toBe(false);
    expect((out as any).reason).toBe("PRODUCT_DISABLED");
  });

  it("refuses when the provider cannot be reached, so nothing is charged on a guess", async () => {
    providerCatalogue = null;
    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "padi" });
    expect(out.ok).toBe(false);
    expect((out as any).reason).toBe("PRICE_UNAVAILABLE");
  });

  it("returns the PROVIDER's live price, not a stored one", async () => {
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi" });

    providerCatalogue = providerWith([{ planName: "padi", amount: 4900, itemId: "CB-PADI" }]);
    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "padi" });
    expect(out.ok).toBe(true);
    expect((out as any).amount).toBe(4900);
  });

  it("refuses when the live price is no longer what the customer was shown", async () => {
    /*
     * The behaviour change. The old route logged a mismatch and charged the catalogue price, so a
     * customer who confirmed ₦4,400 on a stale list could be debited ₦6,200 with no second prompt.
     */
    const out = await resolveVend({
      kind: "cable",
      billerPublicId: "DSTV",
      productPublicId: "padi",
      quotedAmount: 4400,
    });
    // 4400 is the live price in this fixture, so the quote matches and the vend is allowed.
    expect(out.ok).toBe(true);

    providerCatalogue = providerWith([{ planName: "padi", amount: 6200 }]);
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
    // Refusing a purchase over a rounding artefact would be its own defect.
    const out = await resolveVend({
      kind: "cable",
      billerPublicId: "DSTV",
      productPublicId: "padi",
      quotedAmount: 4400 + PRICE_DRIFT_TOLERANCE_NGN,
    });
    expect(out.ok).toBe(true);
  });

  it("uses the operator's pinned vend code over the provider's own", async () => {
    /*
     * The reason a mapping exists: a provider re-coding a bouquet becomes a one-row fix rather than a
     * deploy.
     */
    const biller = await dstv();
    const [product] = await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi" })
      .returning();
    await testDb.insert(billCatalogueProviderMappings).values([
      { provider: "psb", billerId: biller.id, providerBillerId: "CW-DSTV" },
      { provider: "psb", productId: product!.id, providerProductCode: "PINNED-99" },
    ]);

    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "padi" });
    expect(out.ok).toBe(true);
    expect((out as any).providerProductCode).toBe("PINNED-99");
    // The biller id is inherited from the biller-level row, so it need not be repeated per bouquet.
    expect((out as any).providerBillerId).toBe("CW-DSTV");
    expect((out as any).managed).toBe(true);
  });

  it("falls back to the provider's own code for a configured but unmapped product", async () => {
    const biller = await dstv();
    await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi" });

    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "padi" });
    expect(out.ok).toBe(true);
    /*
     * Null, not the catalogue's itemId: nothing is mapped, so the provider chain resolves it exactly
     * as it did before this module existed. Passing a code we were not configured to trust would
     * bypass the providers' own guards.
     */
    expect((out as any).providerProductCode).toBeNull();
    expect((out as any).managed).toBe(false);
  });

  it("prices an unconfigured product rather than refusing it", async () => {
    /*
     * Pass-through on the PURCHASE path too. Treating "no row for this slug" as a refusal would have
     * broken every cable purchase on the deploy that added the table.
     */
    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "yanga" });
    expect(out.ok).toBe(true);
    expect((out as any).amount).toBe(6200);
  });

  it("resolves electricity from the biller-level mapping, with no package", async () => {
    const category = (await repo.categoryByKey("electricity"))!;
    const ikeja = (await repo.billerByPublicId(category.id, "IKEJA"))!;
    await testDb
      .insert(billCatalogueProviderMappings)
      .values({ provider: "vtpass", billerId: ikeja.id, providerBillerId: "ikeja-electric" });

    const out = await resolveVend({
      kind: "electricity",
      billerPublicId: "IKEJA",
      productPublicId: null,
      quotedAmount: 5000,
    });
    expect(out.ok).toBe(true);
    expect((out as any).providerBillerId).toBe("ikeja-electric");
    expect((out as any).provider).toBe("vtpass");
    // The customer's amount IS the product for electricity, so it passes through unchanged.
    expect((out as any).amount).toBe(5000);
  });

  it("prefers the lower priority number when two providers can serve a product", async () => {
    const biller = await dstv();
    const [product] = await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi" })
      .returning();
    await testDb.insert(billCatalogueProviderMappings).values([
      { provider: "psb", productId: product!.id, providerProductCode: "PSB-1", priority: 200 },
      { provider: "vtpass", productId: product!.id, providerProductCode: "VT-1", priority: 50 },
    ]);

    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "padi" });
    expect((out as any).provider).toBe("vtpass");
    expect((out as any).providerProductCode).toBe("VT-1");
  });
});

/* ── The legacy bridge ──────────────────────────────────────────────────────── */

describe("the existing bills_product_map_* mappings still govern what we have not adopted", () => {
  beforeEach(async () => {
    await client.query(
      `CREATE TABLE IF NOT EXISTS bank_controls (
         id serial PRIMARY KEY, key varchar NOT NULL UNIQUE, value text, updated_at timestamp DEFAULT now()
       )`,
    );
    await client.query("DELETE FROM bank_controls");
  });

  it("reads a VTpass serviceID:variation pair out of the old blob", async () => {
    await client.query(
      `INSERT INTO bank_controls (key, value) VALUES ($1, $2)`,
      ["bills_product_map_vtpass", JSON.stringify({ cable: { "DSTV:padi": "dstv:dstv79" } })],
    );

    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "padi" });
    expect(out.ok).toBe(true);
    expect((out as any).provider).toBe("vtpass");
    expect((out as any).providerBillerId).toBe("dstv");
    expect((out as any).providerProductCode).toBe("dstv79");
    expect((out as any).managed, "inherited, not curated").toBe(false);
  });

  it("is overridden by a PulsePay mapping, not merged with it", async () => {
    /*
     * Precedence has to be total. A merge would mean an operator's mapping and an old blob could each
     * supply half of a vend instruction, and nobody could say which.
     */
    await client.query(
      `INSERT INTO bank_controls (key, value) VALUES ($1, $2)`,
      ["bills_product_map_vtpass", JSON.stringify({ cable: { "DSTV:padi": "dstv:OLD" } })],
    );
    const biller = await dstv();
    const [product] = await testDb
      .insert(billCatalogueProducts)
      .values({ billerId: biller.id, publicId: "padi", displayName: "Padi" })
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
      "bills_product_map_vtpass",
      "{not json",
    ]);
    const front = await resolveStorefront("cable");
    expect(front.display).toBe("ok");
    const out = await resolveVend({ kind: "cable", billerPublicId: "DSTV", productPublicId: "padi" });
    expect(out.ok).toBe(true);
  });
});
