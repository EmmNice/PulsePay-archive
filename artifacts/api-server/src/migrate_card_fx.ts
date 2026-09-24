import { pool } from "./db.js";

export const COLUMNS: Array<{ name: string; type: string; comment: string }> = [
  { name: "source_amount_ngn", type: "numeric(14,2)", comment: "NGN the customer paid for this conversion" },
  { name: "fx_rate", type: "numeric(14,4)", comment: "Effective customer rate: base x (1 + markup)" },
  { name: "fx_base_rate", type: "numeric(14,4)", comment: "Wholesale rate at the time of the conversion" },
  { name: "fx_markup_rate", type: "numeric(10,6)", comment: "Spread as a fraction at the time, e.g. 0.015000" },
  { name: "fx_spread_ngn", type: "numeric(14,2)", comment: "Platform margin on this conversion, in NGN" },
  { name: "reversed_at", type: "timestamp", comment: "Set when this transaction was reversed — the atomic claim that prevents reversing it twice" },
  { name: "reversed_by", type: "text", comment: "Admin user id who performed the reversal" },
];

export const SETTINGS: Array<{ key: string; value: string; description: string }> = [
  { key: "fx_base_rate", value: "1650", description: "NGN/USD wholesale exchange rate" },
  { key: "fx_markup_rate", value: "0.015", description: "FX spread on USD card funding, as a fraction (0.015 = 1.5%)" },
  { key: "fx_is_active", value: "true", description: "Whether USD card funding is currently accepting conversions" },
];

export function addColumnSql(col: { name: string; type: string }): string {
  return `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS ${col.name} ${col.type}`;
}

export function commentColumnSql(col: { name: string; comment: string }): string {
  return `COMMENT ON COLUMN card_transactions.${col.name} IS '${col.comment.replace(/'/g, "''")}'`;
}

export async function runCardFxMigrations(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'card_transactions'`,
  );
  if (rows.length === 0) {
    console.log("[CardFX migration] card_transactions does not exist yet — skipping column add.");
    return;
  }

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

  for (const col of COLUMNS) {
    try {
      await pool.query(commentColumnSql(col));
    } catch (e: any) {
      console.warn(`[CardFX migration] Could not comment ${col.name} (harmless):`, e?.message);
    }
  }

  console.log(`[CardFX migration] FX snapshot columns and settings ready (${COLUMNS.length} columns).`);
}
