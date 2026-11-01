import { pool } from "./db";

/**
 * Zero the interest rate on every Vault.
 *
 * A Vault pays no interest (no accrual, settlement or ledger entry), but old rows still carry the
 * former "7.00" default of `vault_savings.interest_rate`. Clearing them stops anything that reads
 * the column from quoting a rate. Idempotent and safe on every boot.
 */
export async function runVaultInterestZeroMigration(): Promise<void> {
  const { rowCount } = await pool.query(
    `UPDATE vault_savings SET interest_rate = '0.00' WHERE interest_rate <> '0.00'`,
  );
  if (rowCount && rowCount > 0) {
    console.log(`[VaultInterest] Zeroed a non-zero interest rate on ${rowCount} vault(s).`);
  }
}
