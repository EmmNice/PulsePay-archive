import { pool } from "./db.js";

export function cardMerchantCommands(): string[] {
  return [
    `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS merchant_name text;`,
    `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS merchant_key text;`,
    `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS merchant_mcc text;`,
    `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS merchant_mid text;`,
    `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS merchant_city text;`,
    `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS merchant_country text;`,

    `
    CREATE TABLE IF NOT EXISTS card_merchants (
      id serial PRIMARY KEY,
      merchant_key text NOT NULL,
      label text NOT NULL,
      sample_descriptor text,
      mcc text,
      domain text,
      logo_url text,
      logo_url_dark text,
      logo_checked_at timestamp,
      logo_ok boolean,
      resolution_source text,
      resolution_score numeric(10, 2),
      resolved_at timestamp,
      review_needed boolean NOT NULL DEFAULT false,
      mark text,
      bg_color text,
      fg_color text,
      seen_count integer NOT NULL DEFAULT 1,
      last_seen_at timestamp DEFAULT now(),
      is_active boolean NOT NULL DEFAULT true,
      updated_by varchar,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    `,
    `CREATE UNIQUE INDEX IF NOT EXISTS card_merchants_merchant_key_idx ON card_merchants (merchant_key);`,
    `CREATE INDEX IF NOT EXISTS card_merchants_resolved_idx ON card_merchants (resolved_at);`,
    `CREATE INDEX IF NOT EXISTS card_merchants_review_idx ON card_merchants (review_needed, seen_count);`,

    `CREATE INDEX IF NOT EXISTS card_transactions_card_created_idx ON card_transactions (card_id, created_at DESC);`,
    `CREATE INDEX IF NOT EXISTS card_transactions_merchant_key_idx ON card_transactions (merchant_key) WHERE merchant_key IS NOT NULL;`,
  ];
}

export async function runCardMerchantMigration(): Promise<void> {
  const commands = cardMerchantCommands();
  for (const sql of commands) {
    try {
      await pool.query(sql);
    } catch (error) {
      console.error(
        `[migrate_card_merchants] FAILED: ${sql.trim().slice(0, 120)}...`,
        error instanceof Error ? error.message : error,
      );
      throw error;
    }
  }
  console.log(`[migrate_card_merchants] applied ${commands.length} statements`);
}
