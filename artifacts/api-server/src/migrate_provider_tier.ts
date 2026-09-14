/**
 * Record what tier the BANK actually holds, separately from the tier we grant.
 *
 * ## Why these columns exist
 *
 * `users.kyc_tier` was being used to mean two different things at once: the limits PulsePay
 * is willing to extend, and the KYC level 9PSB have verified. Those are not the same fact,
 * they are set by different parties, and in production they had silently diverged for every
 * customer above tier 1:
 *
 *   - three customers sat at tier 3, granted by an admin approving a proof of address. No
 *     `wallet_upgrade` call was ever made for tier 3 by any code path, so 9PSB had never
 *     been asked and still reported tier 1.
 *   - two customers sat at tier 2 with `identity_status = 'SIMULATED'`, granted locally
 *     because 9PSB's upgrade queue never completes.
 *
 * Nothing in the system compared the two, so nothing reported it. `wallet_enquiry` returns
 * `data.tier` on every call and it was being parsed, put into a DTO field, and dropped.
 *
 * ## Why on `virtual_accounts` rather than `users`
 *
 * The tier being mirrored is a property of the WALLET — it is 9PSB's answer about one NUBAN,
 * and it arrives from `wallet_enquiry` keyed by account number. A customer with a legacy
 * non-9PSB row and a 9PSB row has one provider tier, belonging to the 9PSB wallet, and
 * putting it on `users` would lose which account it described.
 *
 * It also keeps the mirror next to `account_name`, the other column whose only honest value
 * is whatever the provider currently reports.
 *
 * ## What it deliberately does NOT store
 *
 * The `upgrade_status` message. 9PSB have returned three different answers for the same
 * wallet within minutes — `Pending`, `No record found`, and a FAILED envelope reading
 * `Previous status is: IN-PROGRESS` — so a stored copy would be a snapshot of one of them
 * presented as fact. It is read live at the point somebody asks.
 *
 * Every statement is idempotent.
 */
import { pool } from "./db.js";

export function providerTierCommands(): string[] {
  return [
    /*
     * Text, not an integer. 9PSB return `"1"` as a string and there is no guarantee their
     * vocabulary stays numeric — `"tier2"` already appears in their upgrade webhook message.
     * Storing their answer verbatim keeps this a mirror rather than an interpretation; the
     * comparison against our own tier is done in code, where it can be tested.
     */
    `ALTER TABLE virtual_accounts ADD COLUMN IF NOT EXISTS provider_tier text;`,

    /*
     * Without this, a NULL `provider_tier` is ambiguous between "the bank says nothing" and
     * "we have never asked" — and only one of those is a discrepancy worth acting on.
     */
    `ALTER TABLE virtual_accounts ADD COLUMN IF NOT EXISTS provider_tier_checked_at timestamp;`,

    /*
     * Evidence that a real upgrade request was submitted, and for which tier.
     *
     * This is what makes "we asked and they have not answered" distinguishable from "nobody
     * ever asked" — which was precisely the state of every tier-3 customer, and which no
     * amount of looking at `users.kyc_tier` could reveal.
     */
    `ALTER TABLE virtual_accounts ADD COLUMN IF NOT EXISTS provider_upgrade_requested_tier text;`,
    `ALTER TABLE virtual_accounts ADD COLUMN IF NOT EXISTS provider_upgrade_requested_at timestamp;`,
  ];
}

export async function runProviderTierMigration(): Promise<void> {
  for (const sql of providerTierCommands()) {
    await pool.query(sql);
  }

  /*
   * Report the drift in the boot log. Not a warning per row — this is a wallet-provider
   * disagreement an operator has to resolve with 9PSB, not a bug they can fix by redeploying,
   * so it is stated once with a count.
   */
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
