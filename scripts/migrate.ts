/**
 * Manual migration: creates new tables for the PulsePay overhaul.
 * Run with: tsx scripts/migrate.ts
 */
import { db } from "../server/db";
import { sql } from "drizzle-orm";

async function migrate() {
  console.log("[migrate] Starting schema migration...");

  // 1. Add KYC columns to users table
  await db.execute(sql`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS kyc_tier integer NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS bvn_verified boolean NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS date_of_birth varchar,
      ADD COLUMN IF NOT EXISTS address text,
      ADD COLUMN IF NOT EXISTS monnify_account_reference varchar;
  `);
  console.log("[migrate] ✓ users table KYC columns added");

  // 2. Create virtual_accounts table
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS virtual_accounts (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL REFERENCES users(id),
      account_reference text NOT NULL UNIQUE,
      account_name text NOT NULL,
      account_number text NOT NULL,
      bank_name text NOT NULL,
      bank_code text,
      all_accounts text,
      contract_code text,
      currency_code text DEFAULT 'NGN',
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamp DEFAULT now()
    );
  `);
  console.log("[migrate] ✓ virtual_accounts table created");

  // 3. Create bank_transfers table (drop paystack_events if it exists, which is unused)
  await db.execute(sql`
    DROP TABLE IF EXISTS paystack_events;
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS bank_transfers (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL REFERENCES users(id),
      wallet_id integer NOT NULL REFERENCES wallets(id),
      amount numeric(10, 2) NOT NULL,
      fee numeric(10, 2) NOT NULL DEFAULT 10.00,
      recipient_bank_code text NOT NULL,
      recipient_bank_name text NOT NULL,
      recipient_account_number text NOT NULL,
      recipient_account_name text NOT NULL,
      narration text,
      status text NOT NULL DEFAULT 'pending',
      monnify_reference text,
      created_at timestamp DEFAULT now()
    );
  `);
  console.log("[migrate] ✓ bank_transfers table created");

  // 4. Create virtual_cards table
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS virtual_cards (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL REFERENCES users(id),
      card_id text NOT NULL UNIQUE,
      masked_number text,
      expiry_month text,
      expiry_year text,
      card_type text DEFAULT 'VISA',
      currency text DEFAULT 'USD',
      balance numeric(10, 2) NOT NULL DEFAULT 0.00,
      name_on_card text,
      status text NOT NULL DEFAULT 'active',
      created_at timestamp DEFAULT now()
    );
  `);
  console.log("[migrate] ✓ virtual_cards table created");

  // 5. Create vault_savings table
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS vault_savings (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL REFERENCES users(id),
      wallet_id integer NOT NULL REFERENCES wallets(id),
      name text NOT NULL,
      target_amount numeric(10, 2) NOT NULL,
      saved_amount numeric(10, 2) NOT NULL DEFAULT 0.00,
      interest_rate numeric(5, 2) NOT NULL DEFAULT 7.00,
      lock_until timestamp,
      is_locked boolean NOT NULL DEFAULT false,
      is_broken boolean NOT NULL DEFAULT false,
      is_completed boolean NOT NULL DEFAULT false,
      created_at timestamp DEFAULT now()
    );
  `);
  console.log("[migrate] ✓ vault_savings table created");

  // 6. Create platform_revenue table
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS platform_revenue (
      id serial PRIMARY KEY,
      type text NOT NULL,
      amount numeric(10, 2) NOT NULL,
      reference_id text,
      description text,
      created_at timestamp DEFAULT now()
    );
  `);
  console.log("[migrate] ✓ platform_revenue table created");

  console.log("[migrate] All migrations complete!");
  process.exit(0);
}

migrate().catch((err) => {
  console.error("[migrate] Error:", err);
  process.exit(1);
});
