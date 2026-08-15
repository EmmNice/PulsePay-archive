/**
 * FX snapshot columns on card_transactions, and the FX settings rows.
 *
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * A USD card funding recorded only the dollars credited. The naira paid, the rate
 * used and the margin earned were interpolated into a description string and
 * otherwise thrown away, so:
 *
 *   - the admin FX ledger had to recompute historical conversions at TODAY's
 *     rate, which means every past row silently changed value whenever the
 *     operator updated the rate;
 *   - a reversal converted the dollars back at a hardcoded 1650 rather than at
 *     the rate the customer originally paid, making every reversal a small
 *     unintended FX trade; and
 *   - FX revenue could not be reconciled against the conversions that produced
 *     it.
 *
 * Every statement is idempotent, so this is safe on a fresh database, a
 * partially-migrated one, or one that has already been migrated.
 *
 * ORDERING: this must run BEFORE `drizzle-kit push`, like the other migration
 * scripts. These are pure additive ADD COLUMN IF NOT EXISTS statements so push
 * would converge anyway, but the settings seed below must exist before the first
 * request reads the FX configuration.
 */
import { pool } from "./db.js";

const COLUMNS: Array<{ name: string; type: string; comment: string }> = [
  { name: "source_amount_ngn", type: "numeric(14,2)", comment: "NGN the customer paid for this conversion" },
  { name: "fx_rate", type: "numeric(14,4)", comment: "Effective customer rate: base x (1 + markup)" },
  { name: "fx_base_rate", type: "numeric(14,4)", comment: "Wholesale rate at the time of the conversion" },
  { name: "fx_markup_rate", type: "numeric(10,6)", comment: "Spread as a fraction at the time, e.g. 0.015000" },
  { name: "fx_spread_ngn", type: "numeric(14,2)", comment: "Platform margin on this conversion, in NGN" },
];

/**
 * Defaults for the FX settings the admin panel edits.
 *
 * `fx_base_rate` and `fx_markup_rate` are already seeded by migrate-cards.ts;
 * they are repeated here with ON CONFLICT DO NOTHING so a deployment that
 * somehow lacks them still gets a usable configuration rather than falling
 * through to the code fallback and quoting a rate the operator never set.
 */
const SETTINGS: Array<{ key: string; value: string; description: string }> = [
  { key: "fx_base_rate", value: "1650", description: "NGN/USD wholesale exchange rate" },
  { key: "fx_markup_rate", value: "0.015", description: "FX spread on USD card funding, as a fraction (0.015 = 1.5%)" },
  { key: "fx_is_active", value: "true", description: "Whether USD card funding is currently accepting conversions" },
];

export async function runCardFxMigrations(): Promise<void> {
  // The table is created by migrate-cards.ts. If it is not there yet there is
  // nothing to alter, and adding columns to a table that does not exist would
  // fail the boot for no reason.
  const { rows } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'card_transactions'`,
  );
  if (rows.length === 0) {
    console.log("[CardFX migration] card_transactions does not exist yet — skipping column add.");
    return;
  }

  for (const col of COLUMNS) {
    await pool.query(`ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS ${col.name} ${col.type}`);
    await pool.query(`COMMENT ON COLUMN card_transactions.${col.name} IS $1`, [col.comment]);
  }

  const { rows: settingsTable } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'card_settings'`,
  );
  if (settingsTable.length > 0) {
    for (const s of SETTINGS) {
      await pool.query(
        `INSERT INTO card_settings (key, value, description) VALUES ($1, $2, $3) ON CONFLICT (key) DO NOTHING`,
        [s.key, s.value, s.description],
      );
    }
  }

  console.log(`[CardFX migration] FX snapshot columns and settings ready (${COLUMNS.length} columns).`);
}
