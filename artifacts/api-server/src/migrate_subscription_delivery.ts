import { pool } from "./db.js";

const SUBSCRIPTION_COLUMNS: Array<{ name: string; definition: string }> = [
  { name: "biller_kind", definition: "TEXT" },
  { name: "biller_params", definition: "JSONB" },
];

const ATTEMPT_COLUMNS: Array<{ name: string; definition: string }> = [
  { name: "delivery_status", definition: "TEXT" },
  { name: "delivery_ref", definition: "TEXT" },
  { name: "delivery_detail", definition: "TEXT" },
];

export async function runSubscriptionDeliveryMigration(): Promise<void> {
  for (const col of SUBSCRIPTION_COLUMNS) {
    await pool.query(
      `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS ${col.name} ${col.definition}`,
    );
  }
  for (const col of ATTEMPT_COLUMNS) {
    await pool.query(
      `ALTER TABLE subscription_billing_attempts ADD COLUMN IF NOT EXISTS ${col.name} ${col.definition}`,
    );
  }

  await pool.query(`
    CREATE INDEX IF NOT EXISTS subscription_attempts_delivery_open_idx
      ON subscription_billing_attempts (delivery_status, created_at)
      WHERE delivery_status IN ('pending', 'processing')
  `);

  console.log("[Migration] Subscription delivery targets ready");
}
