import { pool } from "./db.js";

const COLUMNS: Array<{ name: string; definition: string }> = [
  { name: "provider_category", definition: "TEXT" },
  { name: "is_recurring", definition: "BOOLEAN NOT NULL DEFAULT FALSE" },
  { name: "recurring_reason", definition: "TEXT" },
];

export async function runRecurringChargesMigration(): Promise<void> {
  for (const col of COLUMNS) {
    await pool.query(
      `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS ${col.name} ${col.definition}`,
    );
  }

  await pool.query(`
    CREATE INDEX IF NOT EXISTS card_transactions_recurring_idx
      ON card_transactions (user_id, merchant_key, created_at DESC)
      WHERE is_recurring
  `);

  console.log("[Migration] Recurring card-charge signal ready");
}
