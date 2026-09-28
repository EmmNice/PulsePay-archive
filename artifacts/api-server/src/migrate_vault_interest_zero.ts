import { pool } from "./db";

/**
 * Zero the interest rate on every Vault.
 *
 * A Vault pays no interest — there is no accrual job, no settlement path and no ledger entry for it
 * anywhere in the product. But `vault_savings.interest_rate` defaulted to "7.00", and the support
 * assistant read that value and quoted "7% a year" to customers on money that only ever grows by
 * what they put in. The rate is no longer sent to the assistant and the column default is now "0.00",
 * but existing rows still carry the old figure. This clears them so the number cannot resurface
 * anywhere that reads the column.
 *
 * Idempotent: only touches rows that are not already zero, and safe to run on every boot.
 */
export async function runVaultInterestZeroMigration(): Promise<void> {
  const { rowCount } = await pool.query(
    `UPDATE vault_savings SET interest_rate = '0.00' WHERE interest_rate <> '0.00'`,
  );
  if (rowCount && rowCount > 0) {
    console.log(`[VaultInterest] Zeroed a non-zero interest rate on ${rowCount} vault(s).`);
  }
}
