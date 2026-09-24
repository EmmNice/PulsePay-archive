import { pool } from "./db.js";
import { encryptPii } from "./kyc.js";

export async function runCardPciMigration(): Promise<{ panEncrypted: number; cvvDestroyed: number }> {
  const hex = process.env.KYC_ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(
      "KYC_ENCRYPTION_KEY must be a valid 64-character hex key before card PANs can be encrypted at rest",
    );
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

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

    const strays = await client.query(
      `UPDATE virtual_cards
          SET full_card_number = NULL
        WHERE full_card_number IS NOT NULL
          AND full_card_number_encrypted IS NOT NULL`,
    );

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
