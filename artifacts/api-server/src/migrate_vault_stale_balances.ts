import { pool } from "./db.js";

/**
 * Correct vaults that were withdrawn before the zeroing fix, and still report a balance.
 *
 * ## Why a data migration was needed as well as the code fix
 *
 * `storage.withdrawFromVault` used to mark a vault `is_broken` without clearing `saved_amount`.
 * That was fixed on the write path — but a code fix only governs future withdrawals. Every vault
 * emptied before it kept its pre-withdrawal figure, and `saved_amount` is a STORED column, so
 * every reader went on believing it: the customer's screen, `fin/goals.ts`, and the Fin health
 * summary.
 *
 * That is exactly what happened. A customer withdrew ₦1,000 on 3 September, the money reached
 * their wallet (there is a `vault_withdrawal` credit for it), and the vault still displayed
 * "₦1,000.00 of ₦5,000.00". They reported it as the bug not being fixed, and they were right —
 * fixing the writer and leaving the bad rows is half a fix.
 *
 * ## Why it will not zero a vault whose payout is unevidenced
 *
 * `is_broken = true` on its own is NOT sufficient authority to erase a balance. If the vault was
 * marked broken but the credit never landed — the precise failure mode that the old two-statement
 * sweep could produce, and the reason it was made atomic — then that balance is the ONLY record
 * that the customer is owed the money. Zeroing it would destroy the evidence of a debt and the
 * customer would simply lose their savings, silently and permanently.
 *
 * So each row is only cleared when a matching `vault_withdrawal` or `vault_maturity` credit exists
 * on the owner's wallet. Anything else is left exactly as it is, loudly, for a human to settle.
 * A vault that still shows money it does not have is a display bug; a vault whose money vanished
 * with no trace is an unrecoverable loss, and this must never turn the first into the second.
 *
 * A vault with a payout still `pending` is also skipped: the thirty-minute hold owns that row and
 * cancelling it must be able to restore the principal.
 *
 * ## Failure posture
 *
 * Non-fatal, and idempotent. On a healthy database it matches nothing. It reports the count so a
 * repeat appearance in the logs means the write path has regressed.
 */
export async function runVaultStaleBalanceMigration(): Promise<void> {
  /*
   * One statement, so there is no window in which a concurrent withdrawal could be caught
   * half-corrected. The EXISTS clause is the evidence requirement described above.
   */
  const fixed = await pool.query(`
    UPDATE vault_savings v
       SET saved_amount = '0.00'
     WHERE v.is_broken = true
       AND v.saved_amount::numeric > 0
       AND EXISTS (
         SELECT 1
           FROM transactions t
           JOIN wallets w ON w.id = t.to_wallet_id
          WHERE w.user_id = v.user_id
            AND t.type IN ('vault_withdrawal', 'vault_maturity')
            AND t.status = 'completed'
            AND t.note LIKE '%' || v.name || '%'
       )
       AND NOT EXISTS (
         SELECT 1 FROM vault_payouts p
          WHERE p.vault_id = v.id AND p.status = 'pending'
       )
  `);

  if (fixed.rowCount) {
    console.log(
      `[Migration] Cleared a stale balance on ${fixed.rowCount} withdrawn vault(s) — ` +
        `each had an evidenced payout credit`,
    );
  }

  /*
   * Anything left is a vault marked withdrawn with a balance and NO credit to account for it.
   * Reported at error level every boot until somebody settles it, because it means either a
   * customer is owed money or a payout was never recorded — and both need a human.
   */
  const orphaned = await pool.query(`
    SELECT v.id, v.user_id, v.name, v.saved_amount
      FROM vault_savings v
     WHERE v.is_broken = true
       AND v.saved_amount::numeric > 0
       AND NOT EXISTS (
         SELECT 1 FROM vault_payouts p WHERE p.vault_id = v.id AND p.status = 'pending'
       )
  `);
  for (const row of orphaned.rows as Array<{ id: number; user_id: string; name: string; saved_amount: string }>) {
    console.error(
      `[Migration] Vault ${row.id} ("${row.name}", user ${row.user_id}) is marked withdrawn and ` +
        `still holds ₦${row.saved_amount}, with NO payout credit on record. NOT cleared — this may ` +
        `be money owed to the customer and needs settling by hand.`,
    );
  }
}
