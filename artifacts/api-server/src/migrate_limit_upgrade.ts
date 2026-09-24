import { pool } from "./db.js";

const USER_COLUMNS: { name: string; definition: string }[] = [
  { name: "premium_vip_daily_ngn", definition: "numeric(14,2)" },
  { name: "premium_vip_per_txn_ngn", definition: "numeric(14,2)" },
  { name: "premium_vip_balance_uncapped", definition: "boolean NOT NULL DEFAULT false" },
  { name: "premium_vip_granted_at", definition: "timestamp" },
  { name: "premium_vip_granted_by", definition: "text" },
];

export async function runLimitUpgradeMigration(): Promise<void> {
  for (const column of USER_COLUMNS) {
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ${column.name} ${column.definition}`);
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS limit_upgrade_requests (
      id                       serial PRIMARY KEY,
      user_id                  varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status                   text NOT NULL DEFAULT 'PENDING_VIP_REVIEW',
      document_key             text NOT NULL,
      income_source            text NOT NULL,
      expected_monthly_volume  text NOT NULL,
      address                  text NOT NULL,
      submitted_at             timestamp NOT NULL DEFAULT now(),
      reviewed_by              text,
      reviewed_at              timestamp,
      rejection_reason         text,
      granted_daily_ngn        numeric(14,2),
      granted_per_txn_ngn      numeric(14,2),
      granted_balance_uncapped boolean NOT NULL DEFAULT false
    )
  `);

  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS limit_upgrade_requests_one_open_idx
      ON limit_upgrade_requests (user_id)
      WHERE status = 'PENDING_VIP_REVIEW'
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS limit_upgrade_requests_status_idx
      ON limit_upgrade_requests (status, submitted_at)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS limit_upgrade_requests_user_idx
      ON limit_upgrade_requests (user_id, submitted_at)
  `);

  console.log("[Migration] Premium VIP limit upgrade requests ready");
}
