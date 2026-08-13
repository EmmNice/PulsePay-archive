/**
 * Module 1 — revenue margin ledger + fee-engine table guarantees (2026-08-13).
 *
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * Railway deploys do NOT run `drizzle-kit push` (see the build command in
 * railway/nixpacks config — it only installs and builds). So adding a column to
 * the Drizzle model does not create it in the live database. Any code that
 * writes the new column would then fail at runtime with
 * `column "wholesale_cost" does not exist`, which for the transfer path means
 * every outbound transfer 500s.
 *
 * Therefore every schema addition the app depends on has to be applied here, at
 * boot, idempotently.
 *
 * What this applies:
 *   1. platform_revenue.wholesale_cost / net_margin — numeric margin columns, so
 *      profit is aggregatable in SQL instead of being parsed out of a free-text
 *      description string.
 *   2. Backfill of those two columns from the old description format, so the
 *      margin history recorded before this change is not lost.
 *   3. admin_pricing_tiers — created defensively. The dynamic transfer fee
 *      engine SELECTs from this table on every transfer; if it was never pushed,
 *      transfers fail outright.
 *   4. bank_controls — same reasoning; every fee lookup reads it.
 *   5. users.free_transfer_tokens — read and decremented by the fee engine.
 *   6. bank_transfers.fee default 10.00 → 0.00. The old default silently
 *      invented a ₦10 fee for any writer that did not set one explicitly.
 *
 * Safe to run on a fresh database, a partially-migrated one, or repeatedly.
 */
import { pool } from "./db.js";

/**
 * Exported separately from the runner so the exact statements can be executed
 * against a throwaway Postgres in tests without needing the app's pool.
 */
export function revenueMarginCommands(): string[] {
  return [
    // ── 1. Numeric margin columns on the revenue ledger ──────────────────────
    "ALTER TABLE platform_revenue ADD COLUMN IF NOT EXISTS wholesale_cost numeric(10,2)",
    "ALTER TABLE platform_revenue ADD COLUMN IF NOT EXISTS net_margin numeric(10,2)",

    // ── 2. Backfill from the previous text-embedded format ───────────────────
    // Older rows stored margin inside description as:
    //   "... | wholesaleCost=₦10 netMargin=₦40"
    // Recover those numbers instead of leaving historical profit unqueryable.
    // Guarded by `wholesale_cost IS NULL` so re-runs are no-ops, and it never
    // touches rows an admin or newer code has already populated.
    `UPDATE platform_revenue
        SET wholesale_cost = (regexp_match(description, 'wholesaleCost=₦([0-9]+(?:\\.[0-9]+)?)'))[1]::numeric,
            net_margin     = (regexp_match(description, 'netMargin=₦(-?[0-9]+(?:\\.[0-9]+)?)'))[1]::numeric
      WHERE wholesale_cost IS NULL
        AND description ~ 'wholesaleCost=₦[0-9]'
        AND description ~ 'netMargin=₦-?[0-9]'`,

    // ── 3. Dynamic transfer fee tiers (fee engine reads this per transfer) ───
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

    // ── 4. Admin-managed control knobs (every fee lookup reads this) ─────────
    `CREATE TABLE IF NOT EXISTS bank_controls (
        id serial PRIMARY KEY,
        key text NOT NULL UNIQUE,
        value text NOT NULL,
        description text,
        updated_at timestamp DEFAULT now(),
        updated_by text
     )`,

    // ── 5. Free transfer tokens consumed by the fee engine ──────────────────
    "ALTER TABLE users ADD COLUMN IF NOT EXISTS free_transfer_tokens integer NOT NULL DEFAULT 0",

    // ── 6. Drop the misleading ₦10 fee default ──────────────────────────────
    // Only the DEFAULT changes; existing stored fees are untouched.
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
