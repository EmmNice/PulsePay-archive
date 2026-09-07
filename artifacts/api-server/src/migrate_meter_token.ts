/**
 * `transactions.meter_token` — the prepaid electricity token, as its own field.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why the token needed a column
 *
 * It had one home: appended to the customer-visible narration.
 *
 *     note: `${desc}. Token: ${delivery.token}`
 *
 * Three things follow from that, and the third is the expensive one.
 *
 * It is only recoverable by string-parsing prose. Any support tool, export or receipt that wants the
 * token has to find `". Token: "` in free text and hope nobody ever changes the wording.
 *
 * It shares a field with the description a customer reads, so the token cannot be masked, redacted or
 * treated differently from the narration even though it is the one part of the row that is worth money
 * to whoever holds it.
 *
 * And it can only ever be written at the moment of purchase. `getBillsPaymentStatus` returns
 * `{ transactionStatus, description }` and NO token, so a 9PSB electricity vend that does not answer
 * synchronously has nowhere to put a token that arrives later — the poll path returns
 * `{ status: "delivered" }` with the token field simply absent. Electricity was measured returning
 * `202 Transaction in progress` at 20.4 seconds, which makes the asynchronous path the NORMAL one for
 * this product. A customer could be debited, the row correctly settled as completed, and the token they
 * paid for lost.
 *
 * ## What fills it
 *
 * Two writers, and neither may overwrite a token already present:
 *
 *   the purchase response  — when 9PSB returns `data.token` synchronously.
 *   the meterToken webhook — 9PSB's asynchronous notification, which is the only route by which a
 *                            token for a slow vend can reach us at all.
 *
 * ## Idempotent, and non-fatal
 *
 * `ADD COLUMN IF NOT EXISTS`, registered outside the group that refuses to boot. Without the column the
 * webhook logs the token loudly and declines to ack, so 9PSB retries rather than considering it
 * delivered — a missing column becomes a delayed token rather than a lost one.
 */

export const METER_TOKEN_COLUMNS_SQL: readonly string[] = [
  /*
   * Text, not numeric. A prepaid meter token is a 20-digit string that is read out and typed in, and
   * its leading zeros are significant — storing it as a number would silently destroy them.
   */
  `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS meter_token text`,
  /*
   * When it arrived, which is NOT when the transaction was created. For a vend settled by webhook these
   * can be minutes apart, and the gap is the answer to "how long was the customer waiting for their
   * token" — a question the note-based version could not answer at all.
   */
  `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS meter_token_at timestamp`,
];

export const METER_TOKEN_COMMENTS_SQL: readonly string[] = [
  `COMMENT ON COLUMN transactions.meter_token IS
     'The prepaid electricity token from the provider, verbatim. Text because leading zeros are significant. Written either from the synchronous purchase reply or from 9PSB''s meterToken webhook, whichever arrives first; never overwritten once set.'`,
];

export async function runMeterTokenMigration(): Promise<void> {
  const { pool } = await import("./db.js");
  for (const sql of METER_TOKEN_COLUMNS_SQL) await pool.query(sql);
  for (const sql of METER_TOKEN_COMMENTS_SQL) {
    try {
      await pool.query(sql);
    } catch (err) {
      // Cosmetic. Never let a comment fail the migration.
      console.warn(
        `[MeterToken migration] could not add a column comment: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  console.log("[MeterToken] transactions.meter_token ready.");
}
