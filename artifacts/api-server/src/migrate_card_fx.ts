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

export const COLUMNS: Array<{ name: string; type: string; comment: string }> = [
  { name: "source_amount_ngn", type: "numeric(14,2)", comment: "NGN the customer paid for this conversion" },
  { name: "fx_rate", type: "numeric(14,4)", comment: "Effective customer rate: base x (1 + markup)" },
  { name: "fx_base_rate", type: "numeric(14,4)", comment: "Wholesale rate at the time of the conversion" },
  { name: "fx_markup_rate", type: "numeric(10,6)", comment: "Spread as a fraction at the time, e.g. 0.015000" },
  { name: "fx_spread_ngn", type: "numeric(14,2)", comment: "Platform margin on this conversion, in NGN" },
  /*
   * The claim marker for POST /admin/card-transactions/:id/reverse.
   *
   * The route used to decide whether a transaction was reversible with a plain
   * `SELECT` and an `if (tx.type === "REVERSAL")` check, then credit the wallet
   * and insert the REVERSAL row — with nothing atomic tying those steps together.
   * Two admins reversing the same transaction at once, or one admin double-
   * clicking the button, both read "not yet reversed", both credited the wallet,
   * and both inserted a REVERSAL row: one original debit, two refunds.
   *
   * `reversed_at` is the claim. The route now sets it with a conditional UPDATE
   * guarded by `reversed_at IS NULL`, inside the same transaction as the wallet
   * credit — exactly one caller can win that UPDATE, and the loser sees zero rows
   * affected and stops before any money moves.
   */
  { name: "reversed_at", type: "timestamp", comment: "Set when this transaction was reversed — the atomic claim that prevents reversing it twice" },
  { name: "reversed_by", type: "text", comment: "Admin user id who performed the reversal" },
];

/**
 * Defaults for the FX settings the admin panel edits.
 *
 * `fx_base_rate` and `fx_markup_rate` are already seeded by migrate-cards.ts;
 * they are repeated here with ON CONFLICT DO NOTHING so a deployment that
 * somehow lacks them still gets a usable configuration rather than falling
 * through to the code fallback and quoting a rate the operator never set.
 */
export const SETTINGS: Array<{ key: string; value: string; description: string }> = [
  { key: "fx_base_rate", value: "1650", description: "NGN/USD wholesale exchange rate" },
  { key: "fx_markup_rate", value: "0.015", description: "FX spread on USD card funding, as a fraction (0.015 = 1.5%)" },
  { key: "fx_is_active", value: "true", description: "Whether USD card funding is currently accepting conversions" },
];

/** `ALTER TABLE` for one column. Exported so a test can execute it for real. */
export function addColumnSql(col: { name: string; type: string }): string {
  return `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS ${col.name} ${col.type}`;
}

/**
 * `COMMENT ON COLUMN` for one column.
 *
 * The comment is INTERPOLATED, not bound. `COMMENT ON ... IS $1` is a syntax
 * error in Postgres, and shipping it aborted this migration on its first
 * statement — see the note in `runCardFxMigrations`. Values are constants in this
 * file; the quote doubling guards a future apostrophe.
 */
export function commentColumnSql(col: { name: string; comment: string }): string {
  return `COMMENT ON COLUMN card_transactions.${col.name} IS '${col.comment.replace(/'/g, "''")}'`;
}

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

  /*
   * Columns first, and nothing between them that can throw.
   *
   * The first version of this ran `COMMENT ON COLUMN ... IS $1` with a bind
   * parameter immediately after each ALTER. Postgres does not accept parameters
   * in COMMENT ON, so it raised a syntax error on the very first column — which
   * aborted the whole function before the remaining columns were added and before
   * the settings were seeded. The funding route then wrote to columns that did not
   * exist, so every USD card funding failed, and `getFxConfig` fell back to the
   * compiled-in rate while the admin panel showed no FX settings at all.
   *
   * Two lessons applied here: the schema change and the seed are the load-bearing
   * work and run before anything cosmetic, and each comment is individually
   * guarded so a failure to annotate a column can never again prevent the column
   * from existing.
   */
  for (const col of COLUMNS) {
    await pool.query(addColumnSql(col));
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
  } else {
    console.warn(
      "[CardFX migration] card_settings does not exist — the FX rate will fall back to the compiled-in default and the admin panel will show nothing to edit.",
    );
  }

  /*
   * Column comments, last and individually guarded.
   *
   * Interpolated rather than parameterised because COMMENT ON takes no bind
   * parameters. Safe: every value is a constant in this file, and the quote
   * doubling is belt-and-braces against a future comment containing an apostrophe.
   */
  for (const col of COLUMNS) {
    try {
      await pool.query(commentColumnSql(col));
    } catch (e: any) {
      console.warn(`[CardFX migration] Could not comment ${col.name} (harmless):`, e?.message);
    }
  }

  console.log(`[CardFX migration] FX snapshot columns and settings ready (${COLUMNS.length} columns).`);
}
