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
 * ## What that costs, stated plainly
 *
 * The old model had a third state this one does not: a dormant grant that would resume automatically
 * if the customer returned to Tier 3. Under a tier system there is no such thing — a tier is a tier —
 * so an account whose grant is dormant will come back to `TIER_3` rather than to Premium.
 *
 * In production that is exactly one customer, and the remedy is an admin setting their tier, which is
 * now a first-class operation rather than a reviewed grant. The grant columns are left in place as the
 * record of the original decision; they are simply no longer the authority.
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
   * These are the accounts that lose the "would resume at Tier 3" behaviour, and an operator cannot
   * discover them by reading code — the grant is in one column and the tier that suppresses it is in
   * another. Stated at boot so the decision is visible to whoever has to make it, rather than
   * surfacing the day a customer asks why their Ultimate limits did not come back.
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
    console.warn(
      `[Migration] ${rows.length} account(s) hold a Premium grant that is NOT in effect ` +
        `(below Tier 3), so they were left at their provider tier rather than promoted: ` +
        rows.map((r) => `${r.id} (tier ${r.kyc_tier})`).join(", ") +
        `. Their limits are unchanged. Under the tier system a dormant grant no longer resumes on ` +
        `its own — set effective_tier explicitly if Premium is intended.`,
    );
  }
}
