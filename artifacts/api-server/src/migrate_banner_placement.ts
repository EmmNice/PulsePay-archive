/**
 * Give banners a placement, so the Support Centre notice is admin-managed.
 *
 * WHY THIS COLUMN RATHER THAN A NEW TABLE
 * ─────────────────────────────────────────────────────────────────────────────
 * The Support Centre needs a notice area an operator can fill — security tips,
 * incident notices, a scheduled-maintenance warning — without shipping an app
 * release. `app_banners` already has everything that requires: an admin screen,
 * audit logging on every write, activate-one semantics, a cached public route,
 * and a mobile component that renders nothing when there is nothing to show.
 *
 * A `support_notices` table would have meant reimplementing all five, and then
 * maintaining two banner systems that drift.
 *
 * WHY `DEFAULT 'home'` AND NOT NULL
 * ─────────────────────────────────────────────────────────────────────────────
 * Every banner that already exists was created for the dashboard. A nullable
 * column, or one defaulting to anything else, would have silently emptied the
 * home carousel the moment this shipped — the filter would match nothing. The
 * default is what makes this migration invisible to existing content.
 */
import { pool } from "./db.js";

export function bannerPlacementCommands(): string[] {
  return [
    `ALTER TABLE app_banners ADD COLUMN IF NOT EXISTS placement text NOT NULL DEFAULT 'home';`,
    /*
     * Partial, on the filter the public route actually issues: active banners for
     * one surface. Both clients poll this on mount, so it is worth an index even
     * on a table this small.
     */
    `CREATE INDEX IF NOT EXISTS app_banners_placement_active_idx ON app_banners (placement) WHERE is_active = true;`,
  ];
}

export async function runBannerPlacementMigration(): Promise<void> {
  for (const sql of bannerPlacementCommands()) {
    await pool.query(sql);
  }
}
