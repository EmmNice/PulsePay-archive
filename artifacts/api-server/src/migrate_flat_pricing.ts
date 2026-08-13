/**
 * One-time normalisation of transfer pricing to a flat ₦50 (2026-08-13).
 *
 * WHY
 * ─────────────────────────────────────────────────────────────────────────────
 * Production had four bands charging ₦25 / ₦50 / ₦100 / ₦200. The operator's
 * decision is a single flat ₦50 for every transfer, so this aligns the live data
 * with that. It also repairs two defects found while auditing those rows:
 *
 *   1. GAPS. Bands were a full naira apart (…max 5000, next min 5001), so amounts
 *      carrying kobo — ₦5,000.50, ₦50,000.50, ₦200,000.50 — matched no band at
 *      all. Each tier's lower bound is pulled down to one kobo above the previous
 *      upper bound, closing the gaps without creating overlaps.
 *
 *   2. A BELOW-COST TOKEN FEE. 9PSB charges ₦40 at ₦50,000 and above, but the
 *      band spanning ₦5,001–₦50,000 had a ₦25 token fee — so a free-token
 *      transfer of exactly ₦50,000 lost ₦15. Token fees are raised to at least
 *      the provider cost at the top of their band (their documented purpose is
 *      break-even, not loss-making).
 *
 * RUNS ONCE. Guarded by a row in `applied_migrations`, because this rewrites
 * admin-managed pricing: re-running on every boot would silently revert any
 * deliberate price change the operator makes later. The guard is claimed with an
 * INSERT inside the transaction, which also makes it safe when two containers
 * boot simultaneously — the second one finds the row taken and skips.
 */
import { pool } from "./db.js";

const MIGRATION_NAME = "flat_pricing_50_naira_2026_08_13";

/** The flat user-facing fee, in naira. */
export const FLAT_TRANSFER_FEE = "50.00";

/**
 * 9PSB's wholesale cost at the TOP of a band. Cost is monotonic in amount, so the
 * upper bound is the worst case; an unbounded top band is worst-case ₦40.
 * Mirrors psbDisbursementCost() in fees.ts.
 */
const WORST_CASE_COST_SQL = `
  CASE
    WHEN max_amount IS NULL     THEN 40
    WHEN max_amount < 10000     THEN 10
    WHEN max_amount < 50000     THEN 20
    ELSE 40
  END`;

/** Statements applied once the guard row has been claimed. */
export function flatPricingCommands(): string[] {
  return [
    // Every active band charges the same flat fee.
    `UPDATE admin_pricing_tiers SET standard_fee = '${FLAT_TRANSFER_FEE}', updated_at = now(), updated_by = 'migration:flat50'
      WHERE is_active = true AND standard_fee <> '${FLAT_TRANSFER_FEE}'`,

    // Token (free-transfer) fees must never sit below what the provider charges.
    `UPDATE admin_pricing_tiers SET token_fee = GREATEST(token_fee, ${WORST_CASE_COST_SQL}), updated_at = now(), updated_by = 'migration:flat50'
      WHERE is_active = true AND token_fee < (${WORST_CASE_COST_SQL})`,

    // The lowest band must start at zero, or small amounts match nothing.
    `UPDATE admin_pricing_tiers SET min_amount = 0, updated_at = now()
      WHERE is_active = true AND min_amount > 0
        AND id = (SELECT id FROM admin_pricing_tiers WHERE is_active = true ORDER BY min_amount ASC LIMIT 1)`,

    // Close gaps between consecutive bands: pull each lower bound down to one
    // kobo above the previous upper bound. The `>` guard means this only ever
    // shrinks a gap — it can never widen one or introduce an overlap.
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

    // The highest band must be unbounded, or large transfers match nothing.
    `UPDATE admin_pricing_tiers SET max_amount = NULL, updated_at = now()
      WHERE is_active = true AND max_amount IS NOT NULL
        AND id = (SELECT id FROM admin_pricing_tiers WHERE is_active = true ORDER BY min_amount DESC LIMIT 1)`,

    // Keep the no-tier fallback consistent with the flat price.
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

/**
 * Apply the normalisation exactly once.
 * @returns whether this call performed the update (false = already applied).
 */
export async function runFlatPricingMigration(): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query(GUARD_TABLE_SQL);
    await client.query("BEGIN");
    // Claiming the guard row IS the lock: a concurrent booting container gets
    // rowCount 0 here and skips, so the pricing rewrite happens exactly once.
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
