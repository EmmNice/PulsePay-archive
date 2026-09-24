import { pool } from "./db.js";

export function providerTierCommands(): string[] {
  return [
    `ALTER TABLE virtual_accounts ADD COLUMN IF NOT EXISTS provider_tier text;`,

    `ALTER TABLE virtual_accounts ADD COLUMN IF NOT EXISTS provider_tier_checked_at timestamp;`,

    `ALTER TABLE virtual_accounts ADD COLUMN IF NOT EXISTS provider_upgrade_requested_tier text;`,
    `ALTER TABLE virtual_accounts ADD COLUMN IF NOT EXISTS provider_upgrade_requested_at timestamp;`,
  ];
}

export async function runProviderTierMigration(): Promise<void> {
  for (const sql of providerTierCommands()) {
    await pool.query(sql);
  }

  const { rows } = await pool.query<{ ours: number; theirs: string | null; n: string }>(`
    SELECT u.kyc_tier AS ours, va.provider_tier AS theirs, COUNT(*) AS n
      FROM users u
      JOIN virtual_accounts va ON va.user_id = u.id
     WHERE va.provider = 'psb'
       AND va.provider_tier IS NOT NULL
       AND va.provider_tier <> u.kyc_tier::text
     GROUP BY u.kyc_tier, va.provider_tier
     ORDER BY u.kyc_tier DESC;
  `);
  for (const r of rows) {
    console.warn(
      `[Migration] tier mismatch: ${r.n} customer(s) hold tier ${r.ours} here while the ` +
      `provider reports tier ${r.theirs}. The provider's limits are what actually apply at the bank.`,
    );
  }
}
