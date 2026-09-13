/**
 * The PulsePay-owned bill catalogue.
 *
 * ## WHY THIS IS A MIGRATION
 * ─────────────────────────────────────────────────────────────────────────────
 * Deploys do not run `drizzle-kit push`, so a table that exists only in `schema.ts` does not exist
 * in production. Without this the admin catalogue endpoints would answer every request with
 * "relation does not exist" — and because the storefront falls back to the provider catalogue when
 * PulsePay has configured nothing, the symptom would be "the admin screen is broken but payments
 * work", which is easy to misread as a UI bug.
 *
 * ## WHY THE SEED STOPS AT BILLERS
 * ─────────────────────────────────────────────────────────────────────────────
 * Categories and billers are seeded; PACKAGES ARE NOT. That asymmetry is the whole architecture:
 *
 *   • A biller's identity is ours. `DSTV` and the eight disco ids are pinned by our own zod enum
 *     and by `DISCO_ID_TUPLE`, they change roughly never, and both apps already draw tiles for
 *     them. Seeding them means the admin screen opens with the real storefront in it rather than
 *     an empty list an operator has to type out before anything works.
 *   • A package's identity is the PROVIDER's. Its name, its price and its vend code come from
 *     their catalogue and change without telling us. Seeding bouquets would be copying provider
 *     data into our database and then having to keep it in step — the duplication the design
 *     explicitly avoids.
 *
 * So an unconfigured biller passes its provider packages straight through, and configuring a
 * product is how an operator takes over its presentation. See `billCatalogue/README.md`.
 *
 * ## WHY THE CHECK CONSTRAINTS ARE ADDED SEPARATELY
 * ─────────────────────────────────────────────────────────────────────────────
 * Postgres has no `ALTER TABLE ... ADD CONSTRAINT IF NOT EXISTS`. Wrapping each one in a
 * `DO $$ ... IF NOT EXISTS (SELECT 1 FROM pg_constraint ...)` block is not decoration: catching and
 * swallowing the duplicate-object error would also swallow the case where the constraint failed
 * because existing data violates it, which is the one case somebody has to hear about.
 *
 * Idempotent, so it is safe on a fresh database or on one already migrated.
 *
 * ## THE SEED IS A FIRST-RUN CONVENIENCE, NOT A SOURCE OF TRUTH
 * ─────────────────────────────────────────────────────────────────────────────
 * `ON CONFLICT DO NOTHING`, because this runs on every boot and an operator's renamed biller,
 * reordering or disabled row must survive the next deploy. Nothing here ever overwrites a human.
 */
import { DISCOS } from "@workspace/nigeria";
import { pool } from "./db.js";

const CATEGORIES_SQL = [
  `
  CREATE TABLE IF NOT EXISTS bill_catalogue_categories (
    id serial PRIMARY KEY,
    key varchar(40) NOT NULL,
    label text NOT NULL,
    description text,
    icon text,
    sort_order integer NOT NULL DEFAULT 0,
    is_active boolean NOT NULL DEFAULT true,
    updated_by varchar,
    created_at timestamp NOT NULL DEFAULT now(),
    updated_at timestamp NOT NULL DEFAULT now()
  )
  `,
  `COMMENT ON TABLE bill_catalogue_categories IS 'PulsePay-owned bill categories. "key" matches CatalogueKind (cable, electricity).'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS bill_catalogue_categories_key_idx ON bill_catalogue_categories (key)`,
  `CREATE INDEX IF NOT EXISTS bill_catalogue_categories_order_idx ON bill_catalogue_categories (is_active, sort_order)`,
] as const;

const BILLERS_SQL = [
  `
  CREATE TABLE IF NOT EXISTS bill_catalogue_billers (
    id serial PRIMARY KEY,
    category_id integer NOT NULL REFERENCES bill_catalogue_categories(id),
    public_id varchar(60) NOT NULL,
    display_name text NOT NULL,
    description text,
    hint text,
    customer_id_label text,
    amount_is_user_entered boolean NOT NULL DEFAULT false,
    sort_order integer NOT NULL DEFAULT 0,
    is_active boolean NOT NULL DEFAULT true,
    is_featured boolean NOT NULL DEFAULT false,
    metadata jsonb,
    archived_at timestamp,
    created_by varchar,
    updated_by varchar,
    created_at timestamp NOT NULL DEFAULT now(),
    updated_at timestamp NOT NULL DEFAULT now()
  )
  `,
  `COMMENT ON COLUMN bill_catalogue_billers.public_id IS 'WIRE-CRITICAL. Pinned by the cable zod enum and DISCO_ID_TUPLE. Rename display_name instead.'`,
  /*
   * Partial on archived_at so an archived biller can coexist with its replacement. Without that,
   * correcting a mis-created biller would mean destroying the row a historic transaction resolved
   * its provider code through.
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS bill_catalogue_billers_public_id_idx ON bill_catalogue_billers (category_id, public_id) WHERE archived_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS bill_catalogue_billers_storefront_idx ON bill_catalogue_billers (category_id, is_active, sort_order)`,
] as const;

const PRODUCTS_SQL = [
  `
  CREATE TABLE IF NOT EXISTS bill_catalogue_products (
    id serial PRIMARY KEY,
    biller_id integer NOT NULL REFERENCES bill_catalogue_billers(id) ON DELETE CASCADE,
    public_id varchar(120) NOT NULL,
    display_name text NOT NULL,
    description text,
    sort_order integer NOT NULL DEFAULT 0,
    is_active boolean NOT NULL DEFAULT true,
    is_featured boolean NOT NULL DEFAULT false,
    metadata jsonb,
    archived_at timestamp,
    created_by varchar,
    updated_by varchar,
    created_at timestamp NOT NULL DEFAULT now(),
    updated_at timestamp NOT NULL DEFAULT now()
  )
  `,
  `COMMENT ON COLUMN bill_catalogue_products.public_id IS 'WIRE-CRITICAL. The planName slug in historic ledger rows and on the purchase request. Rename display_name instead.'`,
  /*
   * PulsePay's own retail price. Added after the table shipped, so ALTER rather than a column in the
   * CREATE above — the CREATE is IF NOT EXISTS and would be skipped on every existing deployment.
   *
   * Nullable on purpose, and null is NOT "use the provider's price": it means the product has not
   * been priced and cannot be sold. Backfilling it from a provider catalogue here would be exactly
   * the accidental provider-derived pricing this column exists to end.
   */
  `ALTER TABLE bill_catalogue_products ADD COLUMN IF NOT EXISTS retail_amount numeric(12,2)`,
  `COMMENT ON COLUMN bill_catalogue_products.retail_amount IS 'PulsePay retail price in naira - the customer-facing source of truth, independent of any provider price. NULL means NOT PURCHASABLE, never fall back to a provider price.'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS bill_catalogue_products_public_id_idx ON bill_catalogue_products (biller_id, public_id) WHERE archived_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS bill_catalogue_products_storefront_idx ON bill_catalogue_products (biller_id, is_active, sort_order)`,
  `CREATE INDEX IF NOT EXISTS bill_catalogue_products_featured_idx ON bill_catalogue_products (is_featured) WHERE is_featured = true`,
] as const;

const MAPPINGS_SQL = [
  `
  CREATE TABLE IF NOT EXISTS bill_catalogue_provider_mappings (
    id serial PRIMARY KEY,
    provider varchar(30) NOT NULL,
    biller_id integer REFERENCES bill_catalogue_billers(id) ON DELETE CASCADE,
    product_id integer REFERENCES bill_catalogue_products(id) ON DELETE CASCADE,
    provider_biller_id varchar(120),
    provider_product_code varchar(120),
    priority integer NOT NULL DEFAULT 100,
    is_active boolean NOT NULL DEFAULT true,
    created_by varchar,
    updated_by varchar,
    created_at timestamp NOT NULL DEFAULT now(),
    updated_at timestamp NOT NULL DEFAULT now()
  )
  `,
  `COMMENT ON TABLE bill_catalogue_provider_mappings IS 'How a PulsePay biller/product is addressed at one provider. Deliberately holds no price - the provider owns that.'`,
  /*
   * One ACTIVE mapping per (provider, target). Two would make "which code do we vend with?"
   * undecidable at the moment of a debit — the KAEDCO-resolving-to-AEDC collision, expressed as a
   * constraint instead of a regex.
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS bill_catalogue_mapping_biller_idx ON bill_catalogue_provider_mappings (provider, biller_id) WHERE product_id IS NULL AND is_active = true`,
  `CREATE UNIQUE INDEX IF NOT EXISTS bill_catalogue_mapping_product_idx ON bill_catalogue_provider_mappings (provider, product_id) WHERE product_id IS NOT NULL AND is_active = true`,
  `CREATE INDEX IF NOT EXISTS bill_catalogue_mapping_lookup_idx ON bill_catalogue_provider_mappings (product_id, is_active, priority)`,
] as const;

/**
 * The CHECK constraints, guarded individually.
 *
 * `one_target` is the load-bearing one: a row with both a biller and a product is ambiguous about
 * which the code belongs to, and a row with neither is unreachable configuration that reads as
 * working. `provider_known` keeps a typo from becoming a mapping no chain will ever consult.
 */
const CHECKS_SQL = [
  `
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bill_catalogue_mapping_one_target') THEN
      ALTER TABLE bill_catalogue_provider_mappings
        ADD CONSTRAINT bill_catalogue_mapping_one_target
        CHECK ((biller_id IS NOT NULL AND product_id IS NULL) OR (biller_id IS NULL AND product_id IS NOT NULL));
    END IF;
  END $$
  `,
  `
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bill_catalogue_mapping_provider_known') THEN
      ALTER TABLE bill_catalogue_provider_mappings
        ADD CONSTRAINT bill_catalogue_mapping_provider_known
        CHECK (provider IN ('psb', 'vtpass', 'flutterwave'));
    END IF;
  END $$
  `,
] as const;

/** Every statement, in dependency order. Exported so a test can assert over the real DDL. */
export function billCatalogueCommands(): readonly string[] {
  return [...CATEGORIES_SQL, ...BILLERS_SQL, ...PRODUCTS_SQL, ...MAPPINGS_SQL, ...CHECKS_SQL];
}

interface SeedCategory {
  key: string;
  label: string;
  description: string;
  icon: string;
  sort: number;
}

export const BILL_CATALOGUE_CATEGORY_SEED: readonly SeedCategory[] = [
  {
    key: "cable",
    label: "Cable TV",
    description: "Keep a DStv, GOtv or StarTimes bouquet active",
    icon: "tv",
    sort: 10,
  },
  {
    key: "electricity",
    label: "Electricity",
    description: "Top up a prepaid meter or settle a postpaid bill",
    icon: "zap",
    sort: 20,
  },
];

interface SeedBiller {
  categoryKey: string;
  publicId: string;
  displayName: string;
  hint: string | null;
  customerIdLabel: string;
  amountIsUserEntered: boolean;
  sort: number;
}

/**
 * The billers we already sell, so the admin screen opens with the real storefront in it.
 *
 * Cable ids are exactly the three the `POST /api/cable/pay` zod enum accepts, including
 * `Startimes`' mixed case — the id is what the payment route validates, so "correcting" it to
 * `StarTimes` is a payment failure rather than a tidy-up.
 *
 * Discos are derived from `@workspace/nigeria` rather than retyped. That list already feeds the
 * zod enum and both apps' tiles, and a fourth hand-maintained copy is how `KAEDCO` came to resolve
 * to Abuja. Deriving means a ninth disco needs one edit, in the place the other three read from.
 */
export const BILL_CATALOGUE_BILLER_SEED: readonly SeedBiller[] = [
  {
    categoryKey: "cable",
    publicId: "DSTV",
    displayName: "DStv",
    hint: "MultiChoice bouquets",
    customerIdLabel: "Smartcard / IUC number",
    amountIsUserEntered: false,
    sort: 10,
  },
  {
    categoryKey: "cable",
    publicId: "GOTV",
    displayName: "GOtv",
    hint: "MultiChoice bouquets",
    customerIdLabel: "IUC number",
    amountIsUserEntered: false,
    sort: 20,
  },
  {
    categoryKey: "cable",
    publicId: "Startimes",
    displayName: "StarTimes",
    hint: "StarTimes bouquets",
    customerIdLabel: "Smartcard number",
    amountIsUserEntered: false,
    sort: 30,
  },
  ...DISCOS.map((disco, i) => ({
    categoryKey: "electricity",
    publicId: disco.id,
    displayName: disco.label,
    hint: disco.hint ?? null,
    customerIdLabel: "Meter number",
    /* Electricity has no packages: the customer names the amount. */
    amountIsUserEntered: true,
    sort: (i + 1) * 10,
  })),
];

export async function runBillCatalogueMigration(): Promise<void> {
  for (const statement of billCatalogueCommands()) {
    await pool.query(statement);
  }

  /*
   * Parameterised, one statement per row.
   *
   * Not a single multi-row INSERT: eleven small statements on a table this size costs nothing, and
   * one bad value fails one row rather than silently seeding none of them on a fresh database.
   */
  for (const c of BILL_CATALOGUE_CATEGORY_SEED) {
    await pool.query(
      `INSERT INTO bill_catalogue_categories (key, label, description, icon, sort_order)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (key) DO NOTHING`,
      [c.key, c.label, c.description, c.icon, c.sort],
    );
  }

  for (const b of BILL_CATALOGUE_BILLER_SEED) {
    /*
     * The category is resolved in SQL rather than in two round trips, so a seed row can never
     * attach itself to the wrong category id if the categories were inserted in a different order
     * on a previous run.
     *
     * `WHERE NOT EXISTS` rather than `ON CONFLICT`: the unique index is partial
     * (`WHERE archived_at IS NULL`), and Postgres will not use a partial index as an ON CONFLICT
     * arbiter. Restoring an archived biller is an admin action, not something a boot should do.
     */
    await pool.query(
      /*
       * Every parameter is cast explicitly.
       *
       * Not decoration: `$2` appears twice — once in the SELECT list and once in the NOT EXISTS
       * comparison — and Postgres cannot deduce one type for a parameter used in two roles. Without
       * the casts the statement fails with "inconsistent types deduced for parameter $2", which on a
       * fresh database means the billers never seed and the admin screen opens empty.
       */
      `INSERT INTO bill_catalogue_billers
         (category_id, public_id, display_name, hint, customer_id_label, amount_is_user_entered, sort_order)
       SELECT c.id, $2::varchar, $3::text, $4::text, $5::text, $6::boolean, $7::integer
         FROM bill_catalogue_categories c
        WHERE c.key = $1::varchar
          AND NOT EXISTS (
            SELECT 1 FROM bill_catalogue_billers b
             WHERE b.category_id = c.id AND b.public_id = $2::varchar AND b.archived_at IS NULL
          )`,
      [
        b.categoryKey,
        b.publicId,
        b.displayName,
        b.hint,
        b.customerIdLabel,
        b.amountIsUserEntered,
        b.sort,
      ],
    );
  }
}
