import { pool } from "./db.js";
import { encryptPii, looksLikePiiCiphertext } from "./piiCrypto.js";

export async function runDobEncryptionMigration(): Promise<{
  encrypted: number;
  straysCleared: number;
}> {
  const { rows: usersTable } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'users'`,
  );
  if (usersTable.length === 0) {
    console.log("[migrate-dob-encryption] users table absent — skipping.");
    return { encrypted: 0, straysCleared: 0 };
  }

  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS date_of_birth_encrypted text`);

  const hex = process.env.KYC_ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(
      "KYC_ENCRYPTION_KEY must be a valid 64-character hex key before dates of birth can be " +
        "encrypted at rest. The column has been added and reads fall back to the plaintext " +
        "column, so nothing is broken — but the backfill has NOT run.",
    );
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query<{ id: string; date_of_birth: string }>(
      `SELECT id, date_of_birth
         FROM users
        WHERE date_of_birth IS NOT NULL
          AND date_of_birth <> ''
          AND date_of_birth_encrypted IS NULL`,
    );

    let encrypted = 0;
    for (const row of rows) {
      const ciphertext = looksLikePiiCiphertext(row.date_of_birth)
        ? row.date_of_birth
        : encryptPii(row.date_of_birth);
      await client.query(
        `UPDATE users
            SET date_of_birth_encrypted = $1,
                date_of_birth = NULL
          WHERE id = $2`,
        [ciphertext, row.id],
      );
      encrypted += 1;
    }

    const strays = await client.query(
      `UPDATE users
          SET date_of_birth = NULL
        WHERE date_of_birth IS NOT NULL
          AND date_of_birth_encrypted IS NOT NULL`,
    );

    await client.query("COMMIT");

    const straysCleared = strays.rowCount ?? 0;
    if (encrypted || straysCleared) {
      console.log(
        `[migrate-dob-encryption] dates of birth encrypted: ${encrypted}, ` +
          `stray plaintext cleared: ${straysCleared}`,
      );
    }
    return { encrypted, straysCleared };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
