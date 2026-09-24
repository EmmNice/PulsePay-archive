import { pool } from "./db.js";

export function virtualAccountProviderCommands(): string[] {
  return [
    `ALTER TABLE virtual_accounts ADD COLUMN IF NOT EXISTS provider text;`,

    `
    UPDATE virtual_accounts
       SET provider = 'legacy'
     WHERE provider IS NULL
       AND contract_code IS NOT NULL;
    `,

    `
    UPDATE virtual_accounts
       SET provider = 'legacy'
     WHERE provider IS NULL
       AND all_accounts IS NOT NULL
       AND all_accounts <> ''
       AND (
         CASE
           WHEN jsonb_typeof(all_accounts::jsonb) = 'array'
             THEN jsonb_array_length(all_accounts::jsonb) > 1
           ELSE false
         END
       );
    `,

    `
    UPDATE virtual_accounts
       SET provider = 'psb'
     WHERE provider IS NULL
       AND (
            lower(bank_name) LIKE '%9psb%'
         OR lower(bank_name) LIKE '%9 psb%'
         OR lower(bank_name) LIKE '%9 payment service%'
         OR lower(bank_name) LIKE '%9payment service%'
         OR bank_code = '120001'
       );
    `,

    `
    UPDATE virtual_accounts
       SET provider = 'legacy'
     WHERE provider IS NULL;
    `,

    `ALTER TABLE virtual_accounts ALTER COLUMN provider SET DEFAULT 'legacy';`,
    `ALTER TABLE virtual_accounts ALTER COLUMN provider SET NOT NULL;`,

    `
    DO $$
    BEGIN
      BEGIN
        CREATE UNIQUE INDEX IF NOT EXISTS virtual_accounts_active_account_number_idx
          ON virtual_accounts (account_number)
          WHERE is_active;
        RAISE NOTICE 'virtual_accounts: unique active account_number index present';
      EXCEPTION WHEN unique_violation THEN
        RAISE WARNING 'virtual_accounts: CANNOT create unique index — two or more ACTIVE rows share an account_number. Run scripts/audit-virtual-accounts.ts to list them, then --deactivate the stale ones. Attribution is already refusing ambiguous numbers, so money is being held rather than misdirected.';
      END;
    END $$;
    `,
  ];
}

export async function runVirtualAccountProviderMigration(): Promise<void> {
  for (const sql of virtualAccountProviderCommands()) {
    await pool.query(sql);
  }

  const { rows } = await pool.query<{ provider: string; active: string; total: string }>(`
    SELECT provider,
           COUNT(*) FILTER (WHERE is_active) AS active,
           COUNT(*)                          AS total
      FROM virtual_accounts
     GROUP BY provider
     ORDER BY provider;
  `);
  for (const r of rows) {
    console.log(
      `[Migration] virtual_accounts provider="${r.provider}": ${r.total} row(s), ${r.active} active`,
    );
  }
  const legacyActive = rows.find((r) => r.provider === "legacy")?.active ?? "0";
  if (Number(legacyActive) > 0) {
    console.warn(
      `[Migration] ${legacyActive} ACTIVE legacy-provider account(s) remain. These are no longer ` +
      "served to customers or used for attribution. Retire them with " +
      "scripts/audit-virtual-accounts.ts --deactivate once reconciled.",
    );
  }
}
