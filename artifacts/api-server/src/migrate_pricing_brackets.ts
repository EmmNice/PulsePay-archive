/**
 * Realign transfer pricing onto the five canonical amount brackets.
 *
 * ## Why
 *
 * The live bands were the leftovers of several earlier pricing decisions — labels like "Small
 * transfers" and "Everyday transfers" over boundaries nobody had chosen deliberately, plus an
 * operator-entered "token fee" column whose purpose was not obvious from the form. The operator's
 * decision is a fixed set of five amount brackets, each with ONE price they enter:
 *
 *     ₦0 – ₦9,999 · ₦10,000 – ₦49,999 · ₦50,000 – ₦199,999 · ₦200,000 – ₦499,999 · ₦500,000+
 *
 * These are amount brackets, NOT customer tiers: they say nothing about who is sending, only how
 * much, which is what decides the price the backend applies.
 *
 * `seedDefaultPricingTiers` cannot do this, because it deliberately only runs when the table is
 * EMPTY — production has rows, so the seed has been a no-op there since the first boot. Aligning
 * live data needs a migration.
 *
 * ## What it preserves, and what it refuses to preserve
 *
 * The operator's PRICES survive: each new bracket inherits the `standard_fee` that was actually in
 * force for that bracket's lower bound under the old bands, so nobody's pricing silently resets to
 * a default. Two things are not preserved:
 *
 *   • **A price below cost.** Every price is floored at the 9PSB wholesale cost at the top of its
 *     bracket. 9PSB charges ₦10/₦20/₦40 by size whatever we charge, so a fee under that loses
 *     money on every transfer at the expensive end of the bracket — silently, because the transfer
 *     itself succeeds. This is the "don't lose money" requirement made structural.
 *   • **An operator-entered token fee.** `token_fee` is the break-even price by definition, so it
 *     is now DERIVED from the provider cost rather than typed in. It was the confusing field on the
 *     form and it was also the one that could be set into a loss (migrate_flat_pricing had to
 *     repair exactly that: a ₦25 token fee on a band reaching ₦50,000, where 9PSB charges ₦40).
 *
 * ## Runs once
 *
 * Guarded by a row in `applied_migrations`, claimed with an INSERT inside the transaction — which
 * is also the lock, so two containers booting together cannot both rewrite pricing. Re-running on
 * every boot would revert whatever the operator changed afterwards, which is the one thing a
 * pricing migration must never do.
 *
 * Nothing references `admin_pricing_tiers.id`, so replacing the rows is safe; the old set is
 * deleted rather than deactivated so the admin screen shows five brackets and not five plus a
 * museum of superseded ones.
 */
import { pool } from "./db.js";
import { PRICING_BRACKETS, bracketProviderCostCeiling } from "./pricing";

const MIGRATION_NAME = "canonical_pricing_brackets_2026_09_11";

/** The fee to fall back on when no old band covered a bracket's lower bound. */
const FALLBACK_FEE_NGN = 50;

interface OldBand {
  minAmount: number;
  maxAmount: number | null;
  standardFee: number;
}

/**
 * The price that was in force for `amount` under the old bands.
 *
 * Same "first band whose range contains the amount, lowest first" rule the fee engine uses, so
 * what is carried forward is genuinely what customers were being charged — not whichever row
 * happened to sort first.
 */
export function priceInForceAt(amount: number, bands: readonly OldBand[]): number | null {
  const sorted = [...bands].sort((a, b) => a.minAmount - b.minAmount);
  for (const b of sorted) {
    if (amount >= b.minAmount && (b.maxAmount === null || amount <= b.maxAmount)) {
      return b.standardFee;
    }
  }
  return null;
}

/**
 * The rows to write, given whatever was there before.
 *
 * Pure, so the carry-forward and the below-cost floor are unit-testable without a database.
 */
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
    // Never below the provider's cost at the top of the bracket.
    const price = Math.max(carried ?? FALLBACK_FEE_NGN, costCeiling);
    return {
      label: bracket.label,
      minAmount: bracket.minAmount.toFixed(2),
      maxAmount: bracket.maxAmount != null ? bracket.maxAmount.toFixed(2) : null,
      standardFee: price.toFixed(2),
      // Break-even by definition, derived rather than entered.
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

/**
 * Apply the realignment exactly once.
 * @returns whether this call performed the rewrite (false = already applied).
 */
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

    /*
     * Read the ACTIVE bands only. An inactive row is a price the operator switched off, and
     * carrying it forward would resurrect a decision they had already reversed.
     */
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
