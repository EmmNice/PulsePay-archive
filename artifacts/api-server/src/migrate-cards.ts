import { db } from "./db";
import { sql } from "drizzle-orm";

async function migrate() {
  await db.execute(sql`CREATE TABLE IF NOT EXISTS card_transactions (
    id SERIAL PRIMARY KEY,
    card_id TEXT NOT NULL REFERENCES virtual_cards(card_id),
    user_id VARCHAR NOT NULL REFERENCES users(id),
    amount NUMERIC(10,4) NOT NULL,
    currency TEXT NOT NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'SUCCESS',
    description TEXT,
    provider_ref TEXT,
    provider_name TEXT,
    provider_transaction_id TEXT,
    provider_reference TEXT,
    provider_event_type TEXT,
    funding_settled_at TIMESTAMP,
    funding_balance_applied_at TIMESTAMP,
    funding_balance_reversed_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT NOW()
  )`);

  await db.execute(sql`CREATE TABLE IF NOT EXISTS card_settings (
    id SERIAL PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    value TEXT NOT NULL,
    description TEXT,
    updated_at TIMESTAMP DEFAULT NOW(),
    updated_by TEXT
  )`);

  await db.execute(sql`INSERT INTO card_settings (key, value, description) VALUES
    ('fx_base_rate', '1650', 'NGN/USD base exchange rate'),
    ('fx_markup_rate', '0.015', 'FX markup (spread) on USD card funding'),
    ('card_creation_fee_ngn', '0', 'NGN card creation fee in Naira'),
    ('usd_card_creation_fee', '0', 'USD card creation fee in Naira'),
    ('is_card_system_enabled', 'true', 'Master toggle for all virtual card features')
    ON CONFLICT (key) DO NOTHING`);

  console.log("[migrate-cards] Done.");
}

migrate().catch((e) => { console.error(e); process.exit(1); });
