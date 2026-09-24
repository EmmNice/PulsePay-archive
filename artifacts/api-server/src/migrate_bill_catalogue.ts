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
  `CREATE UNIQUE INDEX IF NOT EXISTS bill_catalogue_mapping_biller_idx ON bill_catalogue_provider_mappings (provider, biller_id) WHERE product_id IS NULL AND is_active = true`,
  `CREATE UNIQUE INDEX IF NOT EXISTS bill_catalogue_mapping_product_idx ON bill_catalogue_provider_mappings (provider, product_id) WHERE product_id IS NOT NULL AND is_active = true`,
  `CREATE INDEX IF NOT EXISTS bill_catalogue_mapping_lookup_idx ON bill_catalogue_provider_mappings (product_id, is_active, priority)`,
] as const;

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
    amountIsUserEntered: true,
    sort: (i + 1) * 10,
  })),
];

export async function runBillCatalogueMigration(): Promise<void> {
  for (const statement of billCatalogueCommands()) {
    await pool.query(statement);
  }

  for (const c of BILL_CATALOGUE_CATEGORY_SEED) {
    await pool.query(
      `INSERT INTO bill_catalogue_categories (key, label, description, icon, sort_order)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (key) DO NOTHING`,
      [c.key, c.label, c.description, c.icon, c.sort],
    );
  }

  for (const b of BILL_CATALOGUE_BILLER_SEED) {
    await pool.query(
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
