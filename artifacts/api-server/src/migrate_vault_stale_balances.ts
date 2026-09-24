import { pool } from "./db.js";

export async function runVaultStaleBalanceMigration(): Promise<void> {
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
