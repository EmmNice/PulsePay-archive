import { pool } from "./db.js";

export function revenueMarginCommands(): string[] {
  return [
    "ALTER TABLE platform_revenue ADD COLUMN IF NOT EXISTS wholesale_cost numeric(10,2)",
    "ALTER TABLE platform_revenue ADD COLUMN IF NOT EXISTS net_margin numeric(10,2)",

    `UPDATE platform_revenue
        SET wholesale_cost = (regexp_match(description, 'wholesaleCost=₦([0-9]+(?:\\.[0-9]+)?)'))[1]::numeric,
            net_margin     = (regexp_match(description, 'netMargin=₦(-?[0-9]+(?:\\.[0-9]+)?)'))[1]::numeric
      WHERE wholesale_cost IS NULL
        AND description ~ 'wholesaleCost=₦[0-9]'
        AND description ~ 'netMargin=₦-?[0-9]'`,

    `CREATE TABLE IF NOT EXISTS admin_pricing_tiers (
        id serial PRIMARY KEY,
        label text NOT NULL,
        min_amount numeric(10,2) NOT NULL,
        max_amount numeric(10,2),
        standard_fee numeric(10,2) NOT NULL,
        token_fee numeric(10,2) NOT NULL,
        is_active boolean NOT NULL DEFAULT true,
        sort_order integer NOT NULL DEFAULT 0,
        updated_at timestamp DEFAULT now(),
        updated_by text
     )`,

    `CREATE TABLE IF NOT EXISTS bank_controls (
        id serial PRIMARY KEY,
        key text NOT NULL UNIQUE,
        value text NOT NULL,
        description text,
        updated_at timestamp DEFAULT now(),
        updated_by text
     )`,

    "ALTER TABLE users ADD COLUMN IF NOT EXISTS free_transfer_tokens integer NOT NULL DEFAULT 0",

    "ALTER TABLE bank_transfers ALTER COLUMN fee SET DEFAULT '0.00'",
  ];
}

export async function runRevenueMarginMigrations(): Promise<void> {
  const client = await pool.connect();
  try {
    for (const cmd of revenueMarginCommands()) {
      await client.query(cmd);
    }
    console.log("[Migrate] Revenue margin columns + fee engine tables ensured");
  } finally {
    client.release();
  }
}
