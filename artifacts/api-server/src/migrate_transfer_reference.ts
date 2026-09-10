/**
 * A customer-facing transfer reference, and the structural link from a refund to its transfer.
 *
 * Three findings from the reconciliation audit, one migration, because they are all about
 * `bank_transfers` carrying identifiers it should have had from the start.
 *
 * ── 1. `public_reference` ─────────────────────────────────────────────────────
 *
 * `PP-XFER-<id>` is `bank_transfers.id` and it is shown to customers with a copy button, printed
 * in statements, and sent to the provider as the transfer reference — which typically lands on the
 * RECIPIENT's bank statement. So every transfer discloses the platform's cumulative transfer count
 * to the sender, and to people who are not customers at all.
 *
 * A random reference is added alongside it. The internal `PP-XFER-<id>` is untouched: it is the
 * join key for eight money-path call sites, the provider idempotency key, and the requery
 * identifier, and being stable and derivable is exactly what makes it good at those jobs. One
 * value per job, rather than one value doing four and leaking on the fourth.
 *
 * ── 2. `refund_transaction_id` ────────────────────────────────────────────────
 *
 * A refund credit had NO reference to the transfer that caused it. `card_ledger_reversals` links
 * its credit through `wallet_transaction_id`; the transfer path had no equivalent, so the
 * invariant "no transfer is refunded twice" could not be checked structurally.
 *
 * When I tried to check it anyway I joined credits to transfers BY AMOUNT, and transfers 3 and 4
 * are both ₦1,050 on the same wallet — so each matched both credits and the checker reported a
 * double refund that had not happened. Then I "fixed" it with a ±2-second window and made the same
 * mistake again, because both refunds landed 23 ms apart. The only sound check available was the
 * arithmetic total. This column is what makes it answerable per-transfer.
 *
 * ── 3. UNIQUENESS AT THE DATABASE ────────────────────────────────────────────
 *
 * `transactions.gateway_transaction_reference` had no unique constraint. Uniqueness held by
 * construction — one statement line per transfer — which is a property of today's code rather than
 * a guarantee. A second row sharing a reference would silently corrupt the statement joins that
 * read it, and those joins decide what a customer sees on their statement.
 *
 * Every statement is idempotent and safe to re-run.
 */
import { sql } from "drizzle-orm";
import { db } from "./db.js";
import { generatePublicReference } from "./transfers/publicReference.js";

export const TRANSFER_REFERENCE_DDL: string[] = [
  /*
   * Nullable, because it has to be: the column is added before any row has a value, and the
   * backfill below fills it in. It is NOT made NOT NULL afterwards either — a NOT NULL on a
   * column the application always sets adds nothing, and it would turn a future migration ordering
   * mistake into a failed boot rather than a row an integrity check reports.
   */
  `ALTER TABLE bank_transfers ADD COLUMN IF NOT EXISTS public_reference text`,

  /*
   * The structural link from a transfer to the wallet credit that refunded it.
   *
   * UNIQUE, so one credit cannot be claimed as the refund for two different transfers — which is
   * precisely the confusion the amount-based join fell into.
   */
  `ALTER TABLE bank_transfers ADD COLUMN IF NOT EXISTS refund_transaction_id integer`,

  `CREATE UNIQUE INDEX IF NOT EXISTS bank_transfers_public_reference_key
     ON bank_transfers (public_reference)
     WHERE public_reference IS NOT NULL`,

  `CREATE UNIQUE INDEX IF NOT EXISTS bank_transfers_refund_txn_key
     ON bank_transfers (refund_transaction_id)
     WHERE refund_transaction_id IS NOT NULL`,

  /*
   * ── THE PARTIAL UNIQUE INDEX, AND WHY IT IS PARTIAL ─────────────────────────
   *
   * Scoped to `type = 'bank_transfer'` rather than applied to the whole column.
   *
   * `gateway_transaction_reference` is used by other flows for other providers' identifiers, and
   * this migration has no business asserting uniqueness over values it did not create. Worse, a
   * blanket unique index would fail the migration outright if any unrelated flow legitimately
   * reuses a reference — turning a hardening step into an outage.
   *
   * Within bank transfers the value is `PP-XFER-<bank_transfers.id>`, one row per transfer by
   * construction. Verified before adding it: 78 rows carrying a gateway reference, zero
   * duplicates. So this pins a property that already holds rather than imposing a new one.
   *
   * Deliberately NOT covering the refund credit. The credit is linked through
   * `refund_transaction_id` above, so it does not need — and must not have — the same reference as
   * the original debit; tagging both would make this very index impossible.
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS transactions_bank_transfer_ref_key
     ON transactions (gateway_transaction_reference)
     WHERE type = 'bank_transfer' AND gateway_transaction_reference IS NOT NULL`,

  /*
   * Length and alphabet enforced at the database, mirroring `isPublicReference`.
   *
   * NOT VALID so the constraint applies to every future write without scanning history — the same
   * reasoning `migrate_wallet_integrity.ts` records. The backfill below generates conforming
   * values anyway; this is what stops a hand-written UPDATE putting a sequential id back.
   */
  `ALTER TABLE bank_transfers DROP CONSTRAINT IF EXISTS bank_transfers_public_reference_shape`,
  `ALTER TABLE bank_transfers ADD CONSTRAINT bank_transfers_public_reference_shape
     CHECK (public_reference IS NULL OR public_reference ~ '^PP[0-9A-HJKMNP-TV-Z]{12}$') NOT VALID`,
];

/**
 * Give every existing transfer a public reference.
 *
 * Row by row, because each needs its own random value — a single `UPDATE … SET public_reference =
 * <expr>` would need the expression to be volatile per row, and doing it in application code keeps
 * ONE generator rather than a second implementation in SQL that could drift from the first.
 *
 * Retries on collision rather than assuming 60 bits will not repeat. The unique index is the real
 * guarantee; this just makes the astronomically unlikely case non-fatal.
 */
async function backfillPublicReferences(): Promise<number> {
  const rows: any = await db.execute(
    sql`SELECT id FROM bank_transfers WHERE public_reference IS NULL ORDER BY id`,
  );
  const ids: Array<{ id: number }> = rows.rows ?? rows ?? [];
  let filled = 0;

  for (const row of ids) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await db.execute(sql`
          UPDATE bank_transfers SET public_reference = ${generatePublicReference()}
          WHERE id = ${row.id} AND public_reference IS NULL
        `);
        filled += 1;
        break;
      } catch (e: any) {
        // Unique violation — draw again. Anything else is a real error worth surfacing.
        if (attempt === 4) throw e;
      }
    }
  }
  return filled;
}

export async function runTransferReferenceMigration(): Promise<void> {
  for (const statement of TRANSFER_REFERENCE_DDL) {
    await db.execute(sql.raw(statement));
  }
  const filled = await backfillPublicReferences();
  console.log(
    `[Migrate] transfer references ready${filled > 0 ? ` — backfilled ${filled} public reference(s)` : ""}`,
  );
}
