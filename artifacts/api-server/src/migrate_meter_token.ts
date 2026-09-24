export const METER_TOKEN_COLUMNS_SQL: readonly string[] = [
  `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS meter_token text`,
  `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS meter_token_at timestamp`,
];

export const METER_TOKEN_COMMENTS_SQL: readonly string[] = [
  `COMMENT ON COLUMN transactions.meter_token IS
     'The prepaid electricity token from the provider, verbatim. Text because leading zeros are significant. Written either from the synchronous purchase reply or from 9PSB''s meterToken webhook, whichever arrives first; never overwritten once set.'`,
];

export async function runMeterTokenMigration(): Promise<void> {
  const { pool } = await import("./db.js");
  for (const sql of METER_TOKEN_COLUMNS_SQL) await pool.query(sql);
  for (const sql of METER_TOKEN_COMMENTS_SQL) {
    try {
      await pool.query(sql);
    } catch (err) {
      console.warn(
        `[MeterToken migration] could not add a column comment: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  console.log("[MeterToken] transactions.meter_token ready.");
}
