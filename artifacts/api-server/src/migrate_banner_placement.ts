import { pool } from "./db.js";

export function bannerPlacementCommands(): string[] {
  return [
    `ALTER TABLE app_banners ADD COLUMN IF NOT EXISTS placement text NOT NULL DEFAULT 'home';`,
    `CREATE INDEX IF NOT EXISTS app_banners_placement_active_idx ON app_banners (placement) WHERE is_active = true;`,
  ];
}

export async function runBannerPlacementMigration(): Promise<void> {
  for (const sql of bannerPlacementCommands()) {
    await pool.query(sql);
  }
}
