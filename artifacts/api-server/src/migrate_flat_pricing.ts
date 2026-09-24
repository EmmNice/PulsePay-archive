import { pool } from "./db.js";

const MIGRATION_NAME = "flat_pricing_50_naira_2026_08_13";

export const FLAT_TRANSFER_FEE = "50.00";

const WORST_CASE_COST_SQL = `
  CASE
    WHEN max_amount IS NULL     THEN 40
    WHEN max_amount < 10000     THEN 10
    WHEN max_amount < 50000     THEN 20
    ELSE 40
  END`;

export function flatPricingCommands(): string[] {
  return [
    `UPDATE admin_pricing_tiers SET standard_fee = '${FLAT_TRANSFER_FEE}', updated_at = now(), updated_by = 'migration:flat50'
      WHERE is_active = true AND standard_fee <> '${FLAT_TRANSFER_FEE}'`,

    `UPDATE admin_pricing_tiers SET token_fee = GREATEST(token_fee, ${WORST_CASE_COST_SQL}), updated_at = now(), updated_by = 'migration:flat50'
      WHERE is_active = true AND token_fee < (${WORST_CASE_COST_SQL})`,

    `UPDATE admin_pricing_tiers SET min_amount = 0, updated_at = now()
      WHERE is_active = true AND min_amount > 0
        AND id = (SELECT id FROM admin_pricing_tiers WHERE is_active = true ORDER BY min_amount ASC LIMIT 1)`,

    `WITH ordered AS (
        SELECT id, min_amount, LAG(max_amount) OVER (ORDER BY min_amount ASC) AS prev_max
          FROM admin_pricing_tiers
         WHERE is_active = true
      )
      UPDATE admin_pricing_tiers t
         SET min_amount = o.prev_max + 0.01, updated_at = now()
        FROM ordered o
       WHERE t.id = o.id
         AND o.prev_max IS NOT NULL
         AND t.min_amount > o.prev_max + 0.01`,

    `UPDATE admin_pricing_tiers SET max_amount = NULL, updated_at = now()
      WHERE is_active = true AND max_amount IS NOT NULL
        AND id = (SELECT id FROM admin_pricing_tiers WHERE is_active = true ORDER BY min_amount DESC LIMIT 1)`,

    `INSERT INTO bank_controls (key, value, description)
      VALUES ('outbound_fee_flat_rate', '50', 'Flat bank transfer fee (NGN)')
      ON CONFLICT (key) DO UPDATE SET value = '50', updated_at = now()`,
  ];
}

export const GUARD_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS applied_migrations (
    name text PRIMARY KEY,
    applied_at timestamp NOT NULL DEFAULT now()
  )`;

export async function runFlatPricingMigration(): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query(GUARD_TABLE_SQL);
    await client.query("BEGIN");
    const claim = await client.query(
      "INSERT INTO applied_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING name",
      [MIGRATION_NAME],
    );
    if (claim.rowCount === 0) {
      await client.query("ROLLBACK");
      return false;
    }
    for (const cmd of flatPricingCommands()) {
      await client.query(cmd);
    }
    await client.query("COMMIT");
    console.log("[Migrate] Transfer pricing normalised to a flat ₦50; tier gaps and below-cost token fees repaired.");
    return true;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
