import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const { billCatalogueCommands, BILL_CATALOGUE_BILLER_SEED, BILL_CATALOGUE_CATEGORY_SEED } =
  await import("../migrate_bill_catalogue");
const { DISCOS, DISCO_IDS } = await import("@workspace/nigeria");

const commands = billCatalogueCommands();
const sql = commands.join("\n");

describe("idempotency", () => {
  it("guards every statement so a re-run is a no-op", () => {
    for (const command of commands) {
      const trimmed = command.trim();
      const guarded =
        /CREATE TABLE IF NOT EXISTS/i.test(trimmed) ||
        /ADD COLUMN IF NOT EXISTS/i.test(trimmed) ||
        /CREATE (UNIQUE )?INDEX IF NOT EXISTS/i.test(trimmed) ||
        /^COMMENT ON/i.test(trimmed) ||
        /^DO \$\$/i.test(trimmed);
      expect(guarded, `unguarded statement: ${trimmed.slice(0, 90)}`).toBe(true);
    }
  });

  it("guards each CHECK by name rather than swallowing the error", () => {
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
      expect(create).toContain("created_at timestamp NOT NULL DEFAULT now()");
      expect(create).toContain("updated_at timestamp NOT NULL DEFAULT now()");
    }
  });

  it("keeps the unique indexes partial on archived_at, so archiving frees the public id", () => {
    expect(sql).toContain(
      "bill_catalogue_billers_public_id_idx ON bill_catalogue_billers (category_id, public_id) WHERE archived_at IS NULL",
    );
    expect(sql).toContain(
      "bill_catalogue_products_public_id_idx ON bill_catalogue_products (biller_id, public_id) WHERE archived_at IS NULL",
    );
  });

  it("allows exactly one ACTIVE mapping per provider and target", () => {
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
    const creates = commands.filter((c) => /CREATE TABLE IF NOT EXISTS/i.test(c));
    expect(creates.length).toBe(4);
    for (const create of creates) {
      expect(create, "a price column has appeared in the catalogue").not.toMatch(/\bprice\b/i);
      expect(create).not.toMatch(/\bamount\s+(numeric|integer|decimal|bigint)/i);
      expect(create).not.toMatch(/numeric\s*\(/i);
    }
  });

  it("cascades products and mappings from their parent, but never the category", () => {
    const products = commands.find((c) => c.includes("CREATE TABLE IF NOT EXISTS bill_catalogue_products"))!;
    expect(products).toContain("REFERENCES bill_catalogue_billers(id) ON DELETE CASCADE");

    const billers = commands.find((c) => c.includes("CREATE TABLE IF NOT EXISTS bill_catalogue_billers"))!;
    expect(billers).toContain("REFERENCES bill_catalogue_categories(id)");
    expect(billers).not.toContain("bill_catalogue_categories(id) ON DELETE CASCADE");
  });
});

describe("the first-run seed", () => {
  it("seeds the two categories that match CatalogueKind", () => {
    expect(BILL_CATALOGUE_CATEGORY_SEED.map((c) => c.key)).toEqual(["cable", "electricity"]);
  });

  it("seeds the three cable ids the payment route actually accepts", () => {
    const cable = BILL_CATALOGUE_BILLER_SEED.filter((b) => b.categoryKey === "cable");
    expect(cable.map((b) => b.publicId)).toEqual(["DSTV", "GOTV", "Startimes"]);
    expect(cable.find((b) => b.publicId === "Startimes")!.displayName).toBe("StarTimes");
  });

  it("derives discos from the shared list rather than retyping them", () => {
    const electricity = BILL_CATALOGUE_BILLER_SEED.filter((b) => b.categoryKey === "electricity");
    expect(electricity.map((b) => b.publicId)).toEqual([...DISCO_IDS]);
    expect(electricity).toHaveLength(DISCOS.length);
    for (const disco of DISCOS) {
      const seeded = electricity.find((b) => b.publicId === disco.id)!;
      expect(seeded.displayName).toBe(disco.label);
      expect(seeded.amountIsUserEntered).toBe(true);
    }
  });

  it("seeds no packages at all", () => {
    expect(sql).not.toContain("INSERT INTO bill_catalogue_products");
  });

  it("gives every seeded biller a distinct order within its category", () => {
    for (const key of ["cable", "electricity"]) {
      const orders = BILL_CATALOGUE_BILLER_SEED.filter((b) => b.categoryKey === key).map((b) => b.sort);
      expect(new Set(orders).size, `${key} has duplicate sort orders`).toBe(orders.length);
    }
  });
});
