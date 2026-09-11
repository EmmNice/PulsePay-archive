/**
 * Give a banner a DESTINATION, so it can open an app screen and not only a web page.
 *
 * WHY
 * ─────────────────────────────────────────────────────────────────────────────
 * A banner's tap target was `cta_url`, a free-text field whose placeholder was `https://...`, and
 * the app did exactly one thing with it: `Linking.openURL(banner.ctaUrl)`. There was therefore no
 * way to send a customer to Airtime, Cards or Vault. An operator who typed `/airtime` — the obvious
 * thing to try — got a banner that silently did nothing, because `openURL` cannot navigate an
 * expo-router route.
 *
 * Two columns fix that:
 *
 *   `cta_type`        none | screen | url — how the tap is resolved.
 *   `cta_destination` a stable id from `bannerDestinations.ts` when the type is `screen`.
 *
 * WHY `cta_type` DEFAULTS TO 'url' AND NOT 'none'
 * ─────────────────────────────────────────────────────────────────────────────
 * Every banner that already exists is a `cta_url` opened externally — that is precisely what `url`
 * means. Defaulting to `none` would have made every live banner unclickable the moment this shipped.
 * A row with no `cta_url` renders no button either way, so the default costs nothing for banners
 * that never had a link.
 *
 * WHY THE DESTINATION IS AN ID AND NOT A ROUTE
 * ─────────────────────────────────────────────────────────────────────────────
 * Routes are an implementation detail of the mobile app: `send-external.tsx` could become
 * `transfer/bank.tsx` in any refactor. A banner created in March has to still work in November, so
 * the database stores `send_bank` and the mobile registry owns the mapping to today's route. A
 * parity test asserts both sides carry the same ids, so a destination can never point at a screen
 * that does not exist.
 *
 * Additive and idempotent, so it is safe on every boot and needs no guard row — unlike a migration
 * that REWRITES admin-managed values (see migrate_pricing_brackets.ts, which does need one).
 */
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
