import { pool } from "./db.js";
import { PRICING_BRACKETS, bracketProviderCostCeiling } from "./pricing";

const MIGRATION_NAME = "canonical_pricing_brackets_2026_09_11";

const FALLBACK_FEE_NGN = 50;

interface OldBand {
  minAmount: number;
  maxAmount: number | null;
  standardFee: number;
}

export function priceInForceAt(amount: number, bands: readonly OldBand[]): number | null {
  const sorted = [...bands].sort((a, b) => a.minAmount - b.minAmount);
  for (const b of sorted) {
    if (amount >= b.minAmount && (b.maxAmount === null || amount <= b.maxAmount)) {
      return b.standardFee;
    }
  }
  return null;
}

export function bracketRowsFrom(oldBands: readonly OldBand[]): {
  label: string;
  minAmount: string;
  maxAmount: string | null;
  standardFee: string;
  tokenFee: string;
  sortOrder: number;
}[] {
  return PRICING_BRACKETS.map((bracket, i) => {
    const costCeiling = bracketProviderCostCeiling(bracket);
    const carried = priceInForceAt(bracket.minAmount, oldBands);
    const price = Math.max(carried ?? FALLBACK_FEE_NGN, costCeiling);
    return {
      label: bracket.label,
      minAmount: bracket.minAmount.toFixed(2),
      maxAmount: bracket.maxAmount != null ? bracket.maxAmount.toFixed(2) : null,
      standardFee: price.toFixed(2),
      tokenFee: costCeiling.toFixed(2),
      sortOrder: i + 1,
    };
  });
}

export const GUARD_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS applied_migrations (
    name text PRIMARY KEY,
    applied_at timestamp NOT NULL DEFAULT now()
  )`;

export async function runPricingBracketsMigration(): Promise<boolean> {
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

    const existing = await client.query(
      `SELECT min_amount, max_amount, standard_fee
         FROM admin_pricing_tiers
        WHERE is_active = true`,
    );
    const oldBands: OldBand[] = existing.rows.map((r: any) => ({
      minAmount: parseFloat(String(r.min_amount)),
      maxAmount: r.max_amount == null ? null : parseFloat(String(r.max_amount)),
      standardFee: parseFloat(String(r.standard_fee)),
    }));

    const rows = bracketRowsFrom(oldBands);

    await client.query("DELETE FROM admin_pricing_tiers");
    for (const r of rows) {
      await client.query(
        `INSERT INTO admin_pricing_tiers
           (label, min_amount, max_amount, standard_fee, token_fee, is_active, sort_order, updated_at, updated_by)
         VALUES ($1, $2, $3, $4, $5, true, $6, now(), 'migration:pricing-brackets')`,
        [r.label, r.minAmount, r.maxAmount, r.standardFee, r.tokenFee, r.sortOrder],
      );
    }

    await client.query("COMMIT");
    console.log(
      `[Migrate] Transfer pricing realigned onto ${rows.length} canonical brackets: ` +
        rows.map((r) => `${r.label} → ₦${r.standardFee}`).join(", "),
    );
    return true;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
