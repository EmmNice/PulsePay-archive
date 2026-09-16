/**
 * `users.effective_tier` — the tier PulsePay allows, as opposed to the tier 9PSB verified.
 *
 * See docs/tier-system.md. Every statement is idempotent.
 *
 * ## What this changes for existing customers: nothing
 *
 * The column is nullable and NULL means "follow `kyc_tier`". Every account that has never had an
 * internal tier change therefore reads exactly as it did before, and no backfill has to be right for
 * the system to be correct. That is the property that makes this an extension of the tier system
 * rather than a replacement of it.
 *
 * ## The one backfill, and why it is narrow
 *
 * Premium used to be a GRANT: `premium_vip_daily_ngn` / `premium_vip_per_txn_ngn` /
 * `premium_vip_balance_uncapped`, layered over Tier 3 by `applyPremiumVip` and gated on
 * `kyc_tier = 3`. A grant that IS currently in effect becomes `TIER_3_PREMIUM`, because that is the
 * same entitlement expressed as the tier it always was.
 *
 * A grant that is NOT in effect — held by an account below Tier 3 — is deliberately left alone. Those
 * customers are being enforced at their provider tier today, and a migration that promoted them would
 * hand out ₦5,000,000 daily limits to accounts the money path is currently refusing. A data migration
 * must not be the thing that raises somebody's limits.
 *
 * ## What that costs, stated plainly: nothing
 *
 * I first believed the narrowness cost dormant grant holders their automatic resume at Tier 3, and
 * said so. It does not, and the correction matters enough to record here rather than to quietly drop:
 * `limitsFor` still consults the legacy grant for any row with no internal tier, so the day the
 * provider verifies a dormant holder to Tier 3 the grant applies exactly as it would have before this
 * migration ran. Skipping them changes nothing about their limits in either direction, now or later.
 *
 * That is the whole point — this migration REFUSES to change anybody's limits, which is not the same
 * as taking something away. Pinned by a test in `tierSystem.test.ts`, which is also the test that must
 * fail loudly when `applyPremiumVip` is eventually deleted: at that moment the remaining grant holders
 * genuinely do need real `effective_tier` values, and their limits would otherwise drop silently.
 *
 * The grant columns are left in place as the record of the original decision; they are simply no
 * longer the only way to express the entitlement.
 *
 * ## No CHECK constraint on the values
 *
 * Deliberate, and the reasoning is in the schema comment: the catalogue of tiers is the thing most
 * likely to grow, and a CHECK or an enum type would need a migration to add a member. `parseTierCode`
 * is the gate, and it reads anything unrecognised as NULL — "follow the provider tier" — rather than
 * as the strictest tier, so a value from a future version cannot freeze a customer's money.
 */
import { pool } from "./db.js";

export function effectiveTierCommands(): readonly string[] {
  return [
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS effective_tier text`,

    /*
     * Partial index. The overwhelming majority of rows are NULL and are found by `kyc_tier`; the only
     * queries that want this column are "who has an internal tier set", which is an operator question
     * about a handful of accounts.
     */
    `CREATE INDEX IF NOT EXISTS users_effective_tier_idx
       ON users (effective_tier) WHERE effective_tier IS NOT NULL`,

    /*
     * The narrow backfill described above: a grant that is currently IN EFFECT becomes the tier it
     * always was. `kyc_tier = 3` is the same gate `applyPremiumVip` applies on read, so this promotes
     * exactly the accounts whose limits are ₦5,000,000 today and no others.
     *
     * `effective_tier IS NULL` keeps it idempotent and stops it overwriting a tier an admin has since
     * set by hand.
     */
    `UPDATE users
        SET effective_tier = 'TIER_3_PREMIUM'
      WHERE effective_tier IS NULL
        AND kyc_tier = 3
        AND premium_vip_granted_at IS NOT NULL
        AND (
          premium_vip_daily_ngn IS NOT NULL
          OR premium_vip_per_txn_ngn IS NOT NULL
          OR premium_vip_balance_uncapped = true
        )`,
  ];
}

export async function runEffectiveTierMigration(): Promise<void> {
  for (const sql of effectiveTierCommands()) {
    await pool.query(sql);
  }

  /*
   * Report the dormant grants once, with a count.
   *
   * Not a warning about breakage — nothing about these accounts changed. They are reported because an
   * operator cannot discover them by reading either column alone: the grant is in one and the tier that
   * suppresses it is in another, so "who is holding an entitlement they are not getting" is invisible
   * without this join. Naming them at boot is what lets somebody decide whether Premium was intended,
   * instead of finding out when a customer asks why their Ultimate limits are not showing.
   *
   * The message must not claim their limits dropped. An operator who reads that will go and "restore"
   * a ceiling that was never removed, which is a real ₦5,000,000 change made on a false premise.
   */
  const { rows } = await pool.query<{ id: string; kyc_tier: number }>(`
    SELECT id, kyc_tier
      FROM users
     WHERE effective_tier IS NULL
       AND premium_vip_granted_at IS NOT NULL
       AND kyc_tier <> 3
     ORDER BY kyc_tier DESC
  `);
  if (rows.length > 0) {
    console.info(
      `[Migration] ${rows.length} account(s) hold a Premium grant that is NOT in effect ` +
        `(below Tier 3), so they were left at their provider tier rather than promoted: ` +
        rows.map((r) => `${r.id} (tier ${r.kyc_tier})`).join(", ") +
        `. Their limits are UNCHANGED by this migration, and the grant still applies on its own if ` +
        `the provider later verifies them to Tier 3 — no action is required. Set effective_tier ` +
        `explicitly only if Premium is intended for them NOW, at their current tier.`,
    );
  }
}
