/**
 * The bill-catalogue migration.
 *
 * Asserted as SQL strings rather than by running them, which is why `billCatalogueCommands()` is
 * exported separately from its runner. The point is not that Postgres accepts the DDL — the
 * end-to-end suite proves that against a real server — it is that the DDL says what `schema.ts`
 * says, and that it is safe to run on every boot against a database where it has already run.
 *
 * The class of bug this catches is specific and has bitten this repo: a table declared in
 * `schema.ts` but absent from a migration exists in every developer's type checker and in nobody's
 * production database.
 */
import { describe, it, expect } from "vitest";

/*
 * The migration module imports `pool` at load time, which demands a connection string. Stubbed with
 * an address nothing ever dials: these tests assert over the SQL as text and never open a socket.
 * Same approach as migrate_card_merchants.test.ts, and the reason the commands are exported
 * separately from the runner that uses the pool.
 */
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const { billCatalogueCommands, BILL_CATALOGUE_BILLER_SEED, BILL_CATALOGUE_CATEGORY_SEED } =
  await import("../migrate_bill_catalogue");
const { DISCOS, DISCO_IDS } = await import("@workspace/nigeria");

const commands = billCatalogueCommands();
const sql = commands.join("\n");

describe("idempotency", () => {
  it("guards every statement so a re-run is a no-op", () => {
    /*
     * This runs on EVERY boot. A bare CREATE TABLE or CREATE INDEX would throw on the second
     * deploy — and while this particular migration is non-fatal, a throw would still cost the
     * whole catalogue for the life of that container.
     */
    for (const command of commands) {
      const trimmed = command.trim();
      const guarded =
        /CREATE TABLE IF NOT EXISTS/i.test(trimmed) ||
        /ADD COLUMN IF NOT EXISTS/i.test(trimmed) ||
        /CREATE (UNIQUE )?INDEX IF NOT EXISTS/i.test(trimmed) ||
        /^COMMENT ON/i.test(trimmed) ||
        // CHECK constraints have no IF NOT EXISTS; they are guarded by a pg_constraint lookup.
        /^DO \$\$/i.test(trimmed);
      expect(guarded, `unguarded statement: ${trimmed.slice(0, 90)}`).toBe(true);
    }
  });

  it("guards each CHECK by name rather than swallowing the error", () => {
    /*
     * Catching the duplicate-object error would also catch "the constraint could not be added
     * because existing data violates it", which is the one outcome somebody has to hear about.
     */
    const checks = commands.filter((c) => /^\s*DO \$\$/i.test(c));
    expect(checks.length).toBe(2);
    for (const check of checks) {
      expect(check).toMatch(/SELECT 1 FROM pg_constraint WHERE conname = '[a-z_]+'/);
      expect(check).toContain("ADD CONSTRAINT");
    }
  });
});

describe("the DDL matches schema.ts", () => {
  it("creates all four tables", () => {
    for (const table of [
      "bill_catalogue_categories",
      "bill_catalogue_billers",
      "bill_catalogue_products",
      "bill_catalogue_provider_mappings",
    ]) {
      expect(sql, `${table} is declared in schema.ts but never created`).toContain(
        `CREATE TABLE IF NOT EXISTS ${table}`,
      );
    }
  });

  it("declares every column the schema declares", () => {
    /*
     * Listed explicitly rather than derived from the Drizzle table object. Deriving would be
     * cleverer and would prove less: the failure being guarded against is somebody adding a column
     * to `schema.ts` and forgetting this file, and a derived test would then simply pass on both
     * sides of the omission being fixed.
     */
    const expected: Record<string, string[]> = {
      bill_catalogue_categories: ["key", "label", "description", "icon", "sort_order", "is_active", "updated_by"],
      bill_catalogue_billers: [
        "category_id", "public_id", "display_name", "description", "hint", "customer_id_label",
        "amount_is_user_entered", "sort_order", "is_active", "is_featured", "metadata",
        "archived_at", "created_by", "updated_by",
      ],
      bill_catalogue_products: [
        "biller_id", "public_id", "display_name", "description", "sort_order", "is_active",
        "is_featured", "metadata", "archived_at", "created_by", "updated_by",
      ],
      bill_catalogue_provider_mappings: [
        "provider", "biller_id", "product_id", "provider_biller_id", "provider_product_code",
        "priority", "is_active", "created_by", "updated_by",
      ],
    };

    for (const [table, columns] of Object.entries(expected)) {
      const create = commands.find((c) => c.includes(`CREATE TABLE IF NOT EXISTS ${table}`));
      expect(create, `no CREATE for ${table}`).toBeTruthy();
      for (const column of columns) {
        expect(create, `${table}.${column} missing from the migration`).toMatch(
          new RegExp(`\\b${column}\\b`),
        );
      }
      // Timestamps, on every table, defaulted so a row cannot be undated.
      expect(create).toContain("created_at timestamp NOT NULL DEFAULT now()");
      expect(create).toContain("updated_at timestamp NOT NULL DEFAULT now()");
    }
  });

  it("keeps the unique indexes partial on archived_at, so archiving frees the public id", () => {
    /*
     * Without the predicate, archiving a mis-created biller would still hold its id and the only
     * way to re-create it would be a hard delete — of the row a historic transaction resolved its
     * provider code through.
     */
    expect(sql).toContain(
      "bill_catalogue_billers_public_id_idx ON bill_catalogue_billers (category_id, public_id) WHERE archived_at IS NULL",
    );
    expect(sql).toContain(
      "bill_catalogue_products_public_id_idx ON bill_catalogue_products (biller_id, public_id) WHERE archived_at IS NULL",
    );
  });

  it("allows exactly one ACTIVE mapping per provider and target", () => {
    /*
     * This is the KAEDCO-resolving-to-AEDC collision expressed as a constraint instead of a regex:
     * two live mappings would make "which code do we vend with?" undecidable at the moment of a
     * debit. Partial on is_active so a superseded mapping is kept rather than destroyed.
     */
    expect(sql).toContain(
      "bill_catalogue_mapping_biller_idx ON bill_catalogue_provider_mappings (provider, biller_id) WHERE product_id IS NULL AND is_active = true",
    );
    expect(sql).toContain(
      "bill_catalogue_mapping_product_idx ON bill_catalogue_provider_mappings (provider, product_id) WHERE product_id IS NOT NULL AND is_active = true",
    );
  });

  it("forces a mapping to name exactly one target", () => {
    expect(sql).toContain("bill_catalogue_mapping_one_target");
    expect(sql).toMatch(
      /CHECK \(\(biller_id IS NOT NULL AND product_id IS NULL\) OR \(biller_id IS NULL AND product_id IS NOT NULL\)\)/,
    );
  });

  it("constrains the provider to the three the chain knows", () => {
    expect(sql).toContain("CHECK (provider IN ('psb', 'vtpass', 'flutterwave'))");
  });

  it("stores no price anywhere", () => {
    /*
     * THE ARCHITECTURAL BOUNDARY, asserted rather than documented.
     *
     * The provider owns the live price. A price column here would become a second source of truth
     * the moment the provider changed theirs — which is the divergence bills.ts already records
     * between two providers' cable catalogues (₦19,000 vs ₦7,900 for the same bouquet). If a
     * pricing/markup feature is built later it must be a deliberate, separate decision, and this
     * test is what forces that conversation instead of a column appearing quietly.
     */
    /*
     * Scoped to the CREATE TABLE bodies, not the whole file: the COMMENT ON statements say the word
     * "price" precisely to explain why there is no column, and a test that forbade the explanation
     * along with the thing would push the reasoning out of the file.
     */
    const creates = commands.filter((c) => /CREATE TABLE IF NOT EXISTS/i.test(c));
    expect(creates.length).toBe(4);
    for (const create of creates) {
      expect(create, "a price column has appeared in the catalogue").not.toMatch(/\bprice\b/i);
      expect(create).not.toMatch(/\bamount\s+(numeric|integer|decimal|bigint)/i);
      // `amount_is_user_entered` is a boolean about presentation, not a figure. Nothing else may
      // hold a monetary value.
      expect(create).not.toMatch(/numeric\s*\(/i);
    }
  });

  it("cascades products and mappings from their parent, but never the category", () => {
    const products = commands.find((c) => c.includes("CREATE TABLE IF NOT EXISTS bill_catalogue_products"))!;
    expect(products).toContain("REFERENCES bill_catalogue_billers(id) ON DELETE CASCADE");

    const billers = commands.find((c) => c.includes("CREATE TABLE IF NOT EXISTS bill_catalogue_billers"))!;
    /*
     * No cascade from the category on purpose: deleting a category should be refused while billers
     * hang off it, not silently take the storefront with it.
     */
    expect(billers).toContain("REFERENCES bill_catalogue_categories(id)");
    expect(billers).not.toContain("bill_catalogue_categories(id) ON DELETE CASCADE");
  });
});

describe("the first-run seed", () => {
  it("seeds the two categories that match CatalogueKind", () => {
    expect(BILL_CATALOGUE_CATEGORY_SEED.map((c) => c.key)).toEqual(["cable", "electricity"]);
  });

  it("seeds the three cable ids the payment route actually accepts", () => {
    /*
     * Including `Startimes`' mixed case. The id is what the zod enum on POST /api/cable/pay
     * validates, so "correcting" it to StarTimes is a payment failure rather than a tidy-up — the
     * customer-facing spelling lives in display_name, which is why the two differ here.
     */
    const cable = BILL_CATALOGUE_BILLER_SEED.filter((b) => b.categoryKey === "cable");
    expect(cable.map((b) => b.publicId)).toEqual(["DSTV", "GOTV", "Startimes"]);
    expect(cable.find((b) => b.publicId === "Startimes")!.displayName).toBe("StarTimes");
  });

  it("derives discos from the shared list rather than retyping them", () => {
    /*
     * A fourth hand-maintained copy of the disco list is how `KAEDCO` came to resolve to Abuja.
     * Deriving means a ninth disco needs one edit, in the place the zod enum and both apps' tiles
     * already read from — and it means this test fails if the lists ever diverge.
     */
    const electricity = BILL_CATALOGUE_BILLER_SEED.filter((b) => b.categoryKey === "electricity");
    expect(electricity.map((b) => b.publicId)).toEqual([...DISCO_IDS]);
    expect(electricity).toHaveLength(DISCOS.length);
    for (const disco of DISCOS) {
      const seeded = electricity.find((b) => b.publicId === disco.id)!;
      expect(seeded.displayName).toBe(disco.label);
      // The customer names the amount for electricity; there is no package list to render.
      expect(seeded.amountIsUserEntered).toBe(true);
    }
  });

  it("seeds no packages at all", () => {
    /*
     * The asymmetry IS the architecture. A biller's identity is ours and changes roughly never; a
     * package's name, price and vend code are the provider's and change without telling us.
     * Seeding bouquets would be copying provider data in and then owing it maintenance.
     */
    expect(sql).not.toContain("INSERT INTO bill_catalogue_products");
  });

  it("gives every seeded biller a distinct order within its category", () => {
    // Two billers sharing a sort order render in whatever order the database felt like.
    for (const key of ["cable", "electricity"]) {
      const orders = BILL_CATALOGUE_BILLER_SEED.filter((b) => b.categoryKey === key).map((b) => b.sort);
      expect(new Set(orders).size, `${key} has duplicate sort orders`).toBe(orders.length);
    }
  });
});
