import { pool } from "./db.js";
import { encryptPii, looksLikePiiCiphertext } from "./piiCrypto.js";

/**
 * Move `users.date_of_birth` into `users.date_of_birth_encrypted`.
 *
 * WHY
 * ─────────────────────────────────────────────────────────────────────────────
 * The BVN and NIN in the columns beside it were AES-256-GCM encrypted; the date of
 * birth was plaintext. A dump of this table therefore protected a customer's BVN and
 * handed over the date of birth that is half of a BVN match and one of the standard
 * knowledge-based answers for taking over a bank account by phone.
 *
 * SHAPE, AND WHY IT MATCHES migrate_card_pci.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Encrypt in place, then null the plaintext, one transaction. The transaction is not
 * decoration: a partial run that nulled plaintext without committing ciphertext would
 * destroy the dates of birth of everyone it touched, and there is no second source to
 * recover them from — the customer typed it once, or 9PSB returned it once.
 *
 * Idempotent. Rows whose plaintext is already null are not selected, so repeated
 * startups do nothing, and a row that somehow holds both is cleaned up separately.
 *
 * WHY THIS ONE IS NOT FATAL AT BOOT
 * ─────────────────────────────────────────────────────────────────────────────
 * `runCardPciMigration` throws and refuses to serve, because a plaintext PAN at rest
 * is a compliance breach that must stop the deploy. This one logs and continues, for
 * two reasons that are specific rather than convenient:
 *
 *   1. The only realistic failure is a missing or malformed KYC_ENCRYPTION_KEY, and
 *      that is ALREADY fatal — `startup-validation.ts` reports it and the card PCI
 *      migration, which runs before this, throws on it outright. By the time this
 *      runs the key has been proven.
 *   2. A failure here leaves the table exactly as it was, and `readDateOfBirth()`
 *      falls back to the plaintext column. The degraded state is the pre-migration
 *      state — every customer still works — rather than a blank date of birth for
 *      everyone, which is what refusing to boot would be trading for.
 */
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

  // Additive and nullable: no table rewrite, no lock beyond the catalogue update.
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS date_of_birth_encrypted text`);

  /*
   * Fail closed BEFORE touching a row. Encrypting with the development fallback key
   * would produce ciphertext that looks protected, passes review, and is decryptable
   * by anyone holding this repository — and it would do so having already destroyed
   * the plaintext, so it could not be redone with a real key. `kyc.ts` documents this
   * exact trap for the BVN.
   */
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
      /*
       * A value that is already ciphertext must not be encrypted twice — that would
       * be unrecoverable without knowing how many times it had happened. Move it
       * across as-is instead; `resolveDateOfBirth` reads it correctly either way.
       */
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

    /*
     * Rows that already carried ciphertext but kept the plaintext too — possible if a
     * previous run was interrupted between the UPDATE and the COMMIT of a later batch,
     * or if a write path was fixed after it had already stored both. The ciphertext is
     * authoritative, so the plaintext is redundant and is dropped.
     */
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
