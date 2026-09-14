/**
 * Vault payout settlement — credits withdrawals whose thirty-minute hold has expired.
 *
 * ## Where the money is between the two events
 *
 * Nowhere spendable, and that is the point. `storage.withdrawFromVault` takes the principal out
 * of the vault (zeroing `saved_amount`) and writes a `pending` row in `vault_payouts` recording
 * exactly what it took. No wallet balance changes and no ledger row is written. The customer's
 * total net worth is briefly understated by the payout amount, which is honest — the money is
 * in transit and they have been emailed to say so — and the alternative, crediting first and
 * clawing back on cancellation, would mean a balance that can go down without the customer
 * having spent anything.
 *
 * ## Why the ledger is written here and not at request time
 *
 * The two ledger rows (gross credit, penalty debit) and the `platform_revenue` row are all
 * written at settlement, together, in one transaction. Writing them at request time would mean
 * a cancelled payout had already booked a fee PulsePay never charged and a credit that never
 * happened, and unwinding that needs reversing entries that make a customer's statement read
 * like a mistake. Nothing is recorded until something has actually occurred.
 *
 * ## Concurrency
 *
 * Same shape as `sweep.ts`: a pre-read under `FOR UPDATE` for the amounts, then a conditional
 * `UPDATE … WHERE status = 'pending' AND available_at <= now`, which succeeds at most once no
 * matter how many workers run. If the credit cannot be written the whole transaction rolls
 * back, the row is `pending` again, and the next pass retries — there is no compensating write
 * to get wrong.
 *
 * Unlike `sweep.ts` the amounts here are NOT mutated by the claim, so `RETURNING` would in fact
 * be safe to quote from. The pre-read is kept anyway: it is the pattern the two sibling money
 * paths use after that exact mistake nearly shipped, and a reader should not have to work out
 * which of three near-identical functions is the one where it matters.
 *
 * ## Balance caps
 *
 * Deliberately NOT enforced, for the reason `sweep.ts` documents at greater length: this is the
 * customer's own principal returning from a vault they funded out of this same wallet. It is
 * not new money entering PulsePay, and refusing it would strand savings behind a limit that was
 * already satisfied on the way in.
 */
import { and, eq, sql } from "drizzle-orm";

import { platformRevenue, transactions, vaultPayouts, wallets, type VaultPayout } from "@workspace/db";

import { db } from "../db.js";
import { runningBalance } from "../money.js";
import { penaltyNote } from "./policy.js";
import { PAYOUT_CREDITED, PAYOUT_PENDING } from "./payoutPolicy.js";

/** How many due payouts one pass will credit. */
const DEFAULT_BATCH_SIZE = 200;

export interface VaultSettlementOutcome {
  /** Payouts that looked due when the pass started. */
  scanned: number;
  /** Payouts credited by this pass. */
  credited: number;
  /** Total naira that reached wallets, net of penalties. For the log line and tests. */
  creditedAmount: number;
  /**
   * Payouts another writer had already settled or that the customer cancelled between
   * selection and claim. Not a failure — the claim doing nothing is how concurrency ends.
   */
  skipped: number;
  /** Payouts that raised an error. Their claim rolled back; the next pass retries. */
  failed: number;
  /** Settled payouts, so the caller can email their owners outside the transaction. */
  settled: VaultPayout[];
}

/**
 * Credit one due payout, or establish that there is nothing to credit.
 *
 * Returns the settled row and the net amount that landed, or null when the payout was already
 * settled, cancelled, or is not yet due.
 */
export async function settleOnePayout(
  payoutId: number,
  opts: { now?: Date; database?: typeof db } = {},
): Promise<{ credited: number; payout: VaultPayout } | null> {
  const database = opts.database ?? db;
  const now = opts.now ?? new Date();

  return await database.transaction(async (tx) => {
    const [before] = await tx
      .select()
      .from(vaultPayouts)
      .where(
        and(
          eq(vaultPayouts.id, payoutId),
          eq(vaultPayouts.status, PAYOUT_PENDING),
          sql`${vaultPayouts.availableAt} <= ${now.toISOString()}`,
        ),
      )
      .for("update")
      .limit(1);
    if (!before) return null;

    const gross = Number.parseFloat(before.grossAmount);
    const penalty = Number.parseFloat(before.penaltyAmount);
    const net = Number.parseFloat(before.netAmount);
    /*
     * A payout whose stored figures do not add up is NOT credited and NOT quietly dropped.
     *
     * `net = gross − penalty` is an invariant of the row, established when it was written from
     * a single server-side quote. If it does not hold, something has edited these columns and
     * we do not know which of the three to trust — so the one thing that must not happen is
     * paying out a number we cannot justify. Marked `failed` with a reason, which puts it in
     * the operator queue instead of retrying for ever against a row that will never validate.
     */
    if (
      !Number.isFinite(gross) || !Number.isFinite(penalty) || !Number.isFinite(net) ||
      gross < 0 || penalty < 0 || net < 0 || Math.abs(gross - penalty - net) > 0.005
    ) {
      await tx
        .update(vaultPayouts)
        .set({ status: "failed", failureReason: "Stored amounts do not reconcile", creditedAt: null })
        .where(and(eq(vaultPayouts.id, payoutId), eq(vaultPayouts.status, PAYOUT_PENDING)));
      return null;
    }

    // CLAIM. Conditional on the same state the read asserted, so it succeeds at most once.
    const [claimed] = await tx
      .update(vaultPayouts)
      .set({ status: PAYOUT_CREDITED, creditedAt: now })
      .where(
        and(
          eq(vaultPayouts.id, payoutId),
          eq(vaultPayouts.status, PAYOUT_PENDING),
          sql`${vaultPayouts.availableAt} <= ${now.toISOString()}`,
        ),
      )
      .returning();
    if (!claimed) return null;

    /*
     * An empty payout is legitimately settled: there is nothing to credit and no fee to book,
     * so writing ₦0.00 ledger rows would put a line on a statement implying a movement that did
     * not occur. The claim above stands, which is the correct terminal state.
     */
    if (gross <= 0) return null;

    await tx.execute(sql`SELECT id FROM wallets WHERE id = ${claimed.walletId} FOR UPDATE`);

    /*
     * Gross credit, then explicit penalty debit — the same honest double entry the immediate
     * path used before the hold existed. The net cash effect equals `net_amount`, but the money
     * returned and the fee charged appear as separate lines with chaining running balances, so
     * a customer can reconcile a ₦9,750 arrival against a ₦10,000 vault without calling support.
     */
    const [grossWallet] = await tx
      .update(wallets)
      .set({ balance: sql`${wallets.balance} + ${gross.toFixed(2)}::numeric` })
      .where(eq(wallets.id, claimed.walletId))
      .returning();
    if (!grossWallet) throw new Error("Wallet not found for vault payout");

    const [creditRow] = await tx
      .insert(transactions)
      .values({
        fromWalletId: null,
        toWalletId: claimed.walletId,
        amount: gross.toFixed(2),
        type: "vault_withdrawal",
        status: "completed",
        note: `Vault withdrawal: ${claimed.vaultName ?? `#${claimed.vaultId}`}`,
        ...runningBalance(grossWallet.balance, gross.toFixed(2), "CREDIT"),
      })
      .returning();

    if (penalty > 0) {
      /*
       * The `balance >=` guard is here for the same reason it is on every other debit in
       * this codebase, even though this particular one cannot overdraw today.
       *
       * Why it cannot: the gross credit above lands in the SAME transaction, and the
       * penalty is a percentage of that gross, so the balance is always at least
       * `gross` when this runs. This was therefore the one debit in the product with no
       * `balance >=` predicate, and it was safe by arithmetic rather than by guard.
       *
       * Why it gets one anyway: "safe by arithmetic" is a property of how `penalty` is
       * currently computed, held together by a relationship two files apart. Change the
       * penalty basis, settle a payout whose gross credit is reordered or split, or
       * reuse this block for a fee that is not a fraction of the credit, and the
       * protection silently disappears with nothing failing a test. The guard costs one
       * predicate and makes the safety local and self-evident.
       *
       * `netWallet` was also dereferenced unchecked below — with no predicate the UPDATE
       * always matched, so `netWallet.balance` was safe; with a predicate it might not
       * be, so the refusal is explicit and the whole settlement rolls back.
       */
      const [netWallet] = await tx
        .update(wallets)
        .set({ balance: sql`${wallets.balance} - ${penalty.toFixed(2)}::numeric` })
        .where(
          and(
            eq(wallets.id, claimed.walletId),
            sql`${wallets.balance} >= ${penalty.toFixed(2)}::numeric`,
          ),
        )
        .returning();
      if (!netWallet) {
        throw new Error(
          `Vault payout ${claimed.id}: balance cannot cover the ₦${penalty.toFixed(2)} break ` +
            "penalty after the gross credit — refusing to overdraw the wallet.",
        );
      }
      await tx.insert(transactions).values({
        fromWalletId: claimed.walletId,
        toWalletId: null,
        amount: penalty.toFixed(2),
        type: "vault_break_penalty",
        status: "completed",
        note: penaltyNote(claimed.vaultName ?? `#${claimed.vaultId}`),
        ...runningBalance(netWallet.balance, penalty.toFixed(2), "DEBIT"),
      });
      /*
       * Revenue is booked HERE, not at request time. A cancelled payout must never have
       * contributed to a revenue figure, and it cannot have, because it never reached this line.
       */
      await tx.insert(platformRevenue).values({
        type: "vault_break_penalty",
        amount: penalty.toFixed(2),
        referenceId: String(claimed.vaultId),
        description: `Early break penalty for vault ${claimed.vaultId} (payout ${claimed.id})`,
      });
    }

    // Close the audit loop: the payout row points at the ledger row it produced.
    const [linked] = await tx
      .update(vaultPayouts)
      .set({ transactionId: creditRow?.id ?? null })
      .where(eq(vaultPayouts.id, claimed.id))
      .returning();

    return { credited: net, payout: linked ?? claimed };
  });
}

/**
 * One settlement pass over every payout whose hold has expired.
 *
 * Selection is an ordinary unlocked read — it only decides which ids to attempt, and the
 * per-payout claim is what authorises a credit. A stale or duplicated id here is harmless.
 */
export async function settleDuePayouts(
  opts: { now?: Date; batchSize?: number; database?: typeof db } = {},
): Promise<VaultSettlementOutcome> {
  const database = opts.database ?? db;
  const now = opts.now ?? new Date();
  const batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;

  const due = await database
    .select({ id: vaultPayouts.id })
    .from(vaultPayouts)
    .where(
      and(
        eq(vaultPayouts.status, PAYOUT_PENDING),
        sql`${vaultPayouts.availableAt} <= ${now.toISOString()}`,
      ),
    )
    .orderBy(vaultPayouts.availableAt)
    .limit(batchSize);

  const outcome: VaultSettlementOutcome = {
    scanned: due.length,
    credited: 0,
    creditedAmount: 0,
    skipped: 0,
    failed: 0,
    settled: [],
  };

  for (const { id } of due) {
    try {
      const result = await settleOnePayout(id, { now, database });
      if (result) {
        outcome.credited += 1;
        outcome.creditedAmount += result.credited;
        outcome.settled.push(result.payout);
      } else {
        outcome.skipped += 1;
      }
    } catch (err: any) {
      /*
       * The transaction rolled back, so no money moved and the payout is still pending and
       * still due. Log and continue: one customer's constraint failure must not hold up
       * everybody else's savings.
       */
      outcome.failed += 1;
      console.error(
        `[VaultSettle] Payout ${id} failed — claim rolled back, will retry:`,
        err?.message ?? err,
      );
    }
  }

  return outcome;
}
