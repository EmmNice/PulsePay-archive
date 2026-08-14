import { pool } from "./db.js";
import { encryptPii } from "./kyc.js";

/**
 * PCI migration for stored card credentials.
 *
 * Before this ran, `virtual_cards` held the full PAN and the CVV as plaintext
 * `text` columns. Two different problems, two different correct answers:
 *
 *   PAN  → may be retained if rendered unreadable. Encrypted in place with
 *          AES-256-GCM (KYC_ENCRYPTION_KEY, held in the environment, never in the
 *          database and never exposed to the client), then the plaintext column
 *          is nulled.
 *   CVV  → must NOT be retained after authorisation at all. Encrypting it would
 *          still be a violation, so every value is destroyed outright. Nothing in
 *          the codebase writes it again.
 *
 * Idempotent: rows already migrated (plaintext null) are skipped, so repeated
 * startups are safe. Runs inside one transaction — a partial migration that
 * nulled plaintext without writing ciphertext would destroy the PANs.
 */
export async function runCardPciMigration(): Promise<{ panEncrypted: number; cvvDestroyed: number }> {
  // Fail closed: encrypting with the development fallback key would be
  // indistinguishable from not encrypting at all.
  const hex = process.env.KYC_ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(
      "KYC_ENCRYPTION_KEY must be a valid 64-character hex key before card PANs can be encrypted at rest",
    );
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Encrypt any remaining plaintext PANs.
    const { rows } = await client.query<{ id: number; full_card_number: string }>(
      `SELECT id, full_card_number
         FROM virtual_cards
        WHERE full_card_number IS NOT NULL
          AND full_card_number <> ''
          AND full_card_number_encrypted IS NULL`,
    );

    let panEncrypted = 0;
    for (const row of rows) {
      const ciphertext = encryptPii(row.full_card_number);
      await client.query(
        `UPDATE virtual_cards
            SET full_card_number_encrypted = $1,
                full_card_number = NULL
          WHERE id = $2`,
        [ciphertext, row.id],
      );
      panEncrypted += 1;
    }

    // Any row that already had ciphertext but still carried plaintext: drop the
    // plaintext. (Possible if a previous run was interrupted mid-way.)
    const strays = await client.query(
      `UPDATE virtual_cards
          SET full_card_number = NULL
        WHERE full_card_number IS NOT NULL
          AND full_card_number_encrypted IS NOT NULL`,
    );

    // Destroy every stored CVV. Never encrypt, never keep.
    const cvv = await client.query(
      `UPDATE virtual_cards SET card_cvv = NULL WHERE card_cvv IS NOT NULL`,
    );

    await client.query("COMMIT");

    const cvvDestroyed = cvv.rowCount ?? 0;
    if (panEncrypted || cvvDestroyed || (strays.rowCount ?? 0)) {
      console.log(
        `[migrate-card-pci] PANs encrypted: ${panEncrypted}, stray plaintext cleared: ${strays.rowCount ?? 0}, CVVs destroyed: ${cvvDestroyed}`,
      );
    }
    return { panEncrypted, cvvDestroyed };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
