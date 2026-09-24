import { pool } from "./db.js";

export function bannerDestinationCommands(): string[] {
  return [
    `ALTER TABLE app_banners ADD COLUMN IF NOT EXISTS cta_type text NOT NULL DEFAULT 'url';`,
    `ALTER TABLE app_banners ADD COLUMN IF NOT EXISTS cta_destination text;`,
  ];
}

export async function runBannerDestinationMigration(): Promise<void> {
  for (const sql of bannerDestinationCommands()) {
    await pool.query(sql);
  }
}
