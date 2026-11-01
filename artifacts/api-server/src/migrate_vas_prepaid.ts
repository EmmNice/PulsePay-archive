import { sql } from "drizzle-orm";

import { db } from "./db";

/**
 * Prepaid provider float tables. They hold rows from the retired VTpass integration and stay so
 * that history is preserved; nothing writes to them until a prepaid provider is in the chain.
 */
export const VAS_PREPAID_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS vas_provider_balance_snapshot (
     id           serial PRIMARY KEY,
     provider     text NOT NULL,
     balance_minor bigint NOT NULL,
     source       text NOT NULL,
     taken_at     timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS vas_provider_balance_snapshot_idx
     ON vas_provider_balance_snapshot (provider, taken_at DESC)`,

  `CREATE TABLE IF NOT EXISTS vas_provider_topup (
     id                 serial PRIMARY KEY,
     provider           text NOT NULL,
     amount_minor       bigint NOT NULL CHECK (amount_minor > 0),
     provider_reference text NOT NULL,
     source             text NOT NULL CHECK (source IN
                          ('MANUAL_BANK_TRANSFER','PROVIDER_CREDIT','OPENING_POSITION','ADJUSTMENT')),
     occurred_at        timestamptz NOT NULL,
     recorded_at        timestamptz NOT NULL DEFAULT now(),
     recorded_by        text NOT NULL,
     note               text,
     /** The float balance the operator observed just after it landed, when they recorded one. */
     observed_balance_minor bigint,
     /** The journal transaction this produced, so the row and the entry are mutually traceable. */
     journal_ref        text
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS vas_provider_topup_ref_idx
     ON vas_provider_topup (provider, provider_reference)`,
  `CREATE INDEX IF NOT EXISTS vas_provider_topup_occurred_idx
     ON vas_provider_topup (provider, occurred_at DESC)`,

  `ALTER TABLE vas_provider_balance_snapshot
     ADD COLUMN IF NOT EXISTS environment text NOT NULL DEFAULT 'unknown'`,
  `ALTER TABLE vas_provider_balance_snapshot
     ADD COLUMN IF NOT EXISTS declared_environment text`,
  `ALTER TABLE vas_provider_balance_snapshot
     ADD COLUMN IF NOT EXISTS provider_host text`,
  `CREATE INDEX IF NOT EXISTS vas_provider_balance_snapshot_env_idx
     ON vas_provider_balance_snapshot (provider, environment, taken_at DESC)`,

  `ALTER TABLE vas_provider_topup
     ADD COLUMN IF NOT EXISTS environment text NOT NULL DEFAULT 'unknown'`,
  `ALTER TABLE vas_provider_topup
     ADD COLUMN IF NOT EXISTS declared_environment text`,
  `ALTER TABLE vas_provider_topup
     ADD COLUMN IF NOT EXISTS provider_host text`,
  `ALTER TABLE vas_provider_topup
     ADD COLUMN IF NOT EXISTS provider_response jsonb`,
  `ALTER TABLE vas_provider_topup
     ADD COLUMN IF NOT EXISTS evidence_digest text`,
  `ALTER TABLE vas_provider_topup
     ADD COLUMN IF NOT EXISTS captured_at timestamptz`,

  `CREATE UNIQUE INDEX IF NOT EXISTS vas_provider_topup_opening_idx
     ON vas_provider_topup (provider, environment)
     WHERE source = 'OPENING_POSITION'`,

  `ALTER TABLE vas_provider_topup
     DROP CONSTRAINT IF EXISTS vas_provider_topup_amount_minor_check`,
  `ALTER TABLE vas_provider_topup
     DROP CONSTRAINT IF EXISTS vas_provider_topup_amount_check`,
  `ALTER TABLE vas_provider_topup
     ADD CONSTRAINT vas_provider_topup_amount_check
     CHECK (amount_minor > 0 OR (amount_minor = 0 AND source = 'OPENING_POSITION'))`,
];

export async function runVasPrepaidMigration(): Promise<void> {
  for (const statement of VAS_PREPAID_DDL) {
    await db.execute(sql.raw(statement));
  }
  console.log("[Migrate] VAS provider balance snapshot + top-up tables ready");
}
