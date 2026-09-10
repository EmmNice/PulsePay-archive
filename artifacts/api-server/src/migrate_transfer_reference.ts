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

  /*
   * ── WHO ASKED FOR THE REFUND ────────────────────────────────────────────────
   *
   * `refund_actioned_by` records who APPROVED. Nothing recorded who REQUESTED, so
   * "the approver must not be the requester" was not merely unenforced — it was
   * unenforceable, because the information did not exist.
   *
   * That mattered most on one specific path. `POST /api/admin/transfers/:id/requery` lets an
   * admin send `{ forceReverse: true }` to flag a refund for a transfer THE PROVIDER HAS NO
   * RECORD OF — deliberately, because sometimes that is the right call. But the same admin could
   * then approve their own flag, so one person could originate and authorise a payout against a
   * transfer no provider ever confirmed had failed. That is the exact shape of self-authorised
   * money movement four-eyes exists to prevent.
   *
   * NULL means SYSTEM-INITIATED — the reconciler cron, the transfer route on a confirmed provider
   * failure, or a 9PSB reversal webhook. Those have no human requester, so any authorised approver
   * may approve them: there is nobody to separate the approver from, and refusing would strand
   * every automatically-detected failed transfer. The separation rule bites precisely when a
   * HUMAN asked, which is when it means something.
   */
  `ALTER TABLE bank_transfers ADD COLUMN IF NOT EXISTS refund_requested_by varchar`,
  `ALTER TABLE bank_transfers ADD COLUMN IF NOT EXISTS refund_requested_at timestamp`,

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
   * ── ONE REFUND CREDIT PER TRANSFER, ENFORCED BY THE DATABASE ────────────────
   *
   * The refund credit had no reference at all, so nothing here prevented a transfer being refunded
   * twice — the guarantee was `approveTransferRefund` reading `refund_status = 'REQUESTED'` under a
   * row lock and declining otherwise. That guard is correct and remains; it is simply not the kind
   * of thing a refund should rest on alone, because the failure mode is paying a customer twice out
   * of PulsePay's float and the bill path had already solved it properly with `uniq_bill_refund_ref`.
   *
   * The credit now carries `XFER-REFUND-<bank_transfers.id>` (see `transferRefundReference`), and
   * this index makes a second one impossible regardless of what the application believes.
   *
   * ## Why this is safe to add to a live database
   *
   * The prefix is NEW, so no existing row matches the predicate and the index cannot fail on
   * historical data. Refunds already made — the ₦2,250 replay credits among them — keep their NULL
   * reference and are simply not in the index. That is deliberate: back-filling a reference onto a
   * settled financial record would be rewriting history to satisfy a constraint, and those rows are
   * already protected against double-claim by the UNIQUE `bank_transfers.refund_transaction_id`
   * above. New refunds get the stronger guarantee; old ones keep the one they were made under.
   *
   * ## Why not reuse `uniq_bill_refund_ref`
   *
   * Its predicate is `LIKE 'REFUND-%'` and it keys on a `transactions.id`. Transfer refunds key on
   * a `bank_transfers.id`, so sharing that namespace would make `REFUND-5` ambiguous between two id
   * spaces and a collision between them would refuse a legitimate refund for the wrong reason.
   * Disjoint prefix, disjoint index, distinct constraint name for error classification.
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS uniq_transfer_refund_ref
     ON transactions (gateway_transaction_reference)
     WHERE gateway_transaction_reference LIKE 'XFER-REFUND-%'`,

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
