/**
 * Vault maturity sweep — pays out vaults whose lock has expired.
 *
 * ## The defect this replaces
 *
 * The sweep used to mark the vault complete with one statement and credit the
 * wallet with another:
 *
 *     UPDATE vault_savings SET is_completed = true WHERE id = ? AND is_completed = false
 *     -- ← anything that goes wrong here strands the money
 *     storage.creditWallet(...)
 *
 * Both statements were correct in isolation. The problem was the gap between
 * them. A crash, a deploy, a connection reset or a statement timeout in that gap
 * left the vault marked `is_completed = true` with no credit written — and
 * because the selection query filters on `is_completed = false`, that row was
 * then invisible to every future sweep. There was no retry path, no error and no
 * alert. The customer's principal simply stopped existing.
 *
 * The previous author saw the hazard and added a compensating write: on a credit
 * failure, set `is_completed` back to `false`. That narrows the window but cannot
 * close it, because the compensating write is itself a separate statement that
 * can fail — and it was wrapped in `.catch(() => {})`, so when it did fail it
 * failed silently. A compensating action can only recover from an error the
 * process survives. It does nothing for the case that matters most, which is the
 * process not surviving.
 *
 * ## What this does instead
 *
 * The claim and the credit are the same transaction. There is no gap, so there is
 * nothing to compensate for: if the credit cannot be written, the claim is rolled
 * back by Postgres and the vault is simply still open for the next run. This is
 * the pattern `storage.withdrawFromVault` and `chargeMaintenance` already use,
 * and the comment in the latter puts it best — rollback releases the claim for
 * free, and there is no compensating write to get wrong.
 *
 * ## Two further fixes worth naming
 *
 * The old selection required `is_locked = true`. A matured vault whose lock flag
 * had been cleared for any reason was excluded permanently — the same
 * money-stranding failure by a different route. Maturity is a property of
 * `lock_until` having passed, so that is what is tested, and `is_locked` is
 * cleared as part of the payout because a vault that has been paid out is not
 * locked any more.
 *
 * The old code skipped a vault whose owner had no wallet, logging an error every
 * hour forever. Wallets are created on demand everywhere else in this codebase;
 * this now does the same, inside the transaction.
 *
 * ## Balance caps
 *
 * The credit deliberately does NOT enforce the KYC balance cap. A maturity payout
 * is the customer's own principal coming back from a vault they funded from this
 * same wallet — it is not new money entering the system, and refusing it would
 * strand savings indefinitely behind a limit that was already satisfied when the
 * money went in. Inbound funding from outside PulsePay is where the cap belongs,
 * and it is enforced there.
 */
import { and, eq, isNotNull, sql } from "drizzle-orm";

import { transactions, vaultSavings, wallets, type VaultSaving } from "@workspace/db";

import { db } from "../db.js";
import { runningBalance } from "../money.js";

/** How many matured vaults one pass will pay out. */
const DEFAULT_BATCH_SIZE = 200;

export interface VaultSweepOutcome {
  /** Vaults that looked due when the pass started. */
  scanned: number;
  /** Vaults paid out by this pass. */
  credited: number;
  /** Total naira credited, for the log line and for tests. */
  creditedAmount: number;
  /**
   * Vaults another writer had already settled, or that held nothing to pay out.
   * Not a failure: the claim doing nothing is how concurrency is meant to end.
   */
  skipped: number;
  /** Vaults that raised an error. Their claim was rolled back; the next pass retries. */
  failed: number;
}

/**
 * Pay out one matured vault, or establish that there is nothing to pay.
 *
 * Everything happens in a single transaction: the claim, the wallet resolution,
 * the balance update and both ledger writes. The claim is a conditional UPDATE
 * scoped to the exact state we believe the row is in, so it succeeds at most
 * once no matter how many workers run this concurrently.
 *
 * Returns the amount credited, or null when the vault was already settled by
 * someone else or held nothing.
 */
export async function sweepOneVault(
  vaultId: number,
  opts: { now?: Date; database?: typeof db } = {},
): Promise<{ credited: number; vault: VaultSaving } | null> {
  const database = opts.database ?? db;
  const now = opts.now ?? new Date();

  return await database.transaction(async (tx) => {
    /*
     * CLAIM. The WHERE clause is the entire concurrency control: it asserts the
     * vault is still open, still matured, and has not been broken by a manual
     * withdrawal racing this sweep. `is_locked` is cleared here too — the lock
     * has served its purpose and leaving it set would misreport a paid-out vault
     * as still locked.
     */
    /*
     * `saved_amount` is zeroed as part of the claim, for the same reason as in
     * `withdrawFromVault`: it is a STORED column and a paid-out vault that still reports a
     * balance is believed by every reader — the customer's screen, `fin/goals.ts`, and the Fin
     * health summary, which sums `saved_amount` for vaults `WHERE is_completed = false` without
     * excluding paid-out ones.
     *
     * The order below is load-bearing. `UPDATE … RETURNING` in Postgres returns the NEW row, so
     * `claimed.savedAmount` would be "0.00" and the payout computed from it would be nothing —
     * the vault would be marked complete and the customer would receive zero. The principal is
     * therefore read first, under `FOR UPDATE`, and the payout is computed from THAT.
     */
    const [beforeClaim] = await tx
      .select({ savedAmount: vaultSavings.savedAmount })
      .from(vaultSavings)
      .where(
        and(
          eq(vaultSavings.id, vaultId),
          eq(vaultSavings.isCompleted, false),
          eq(vaultSavings.isBroken, false),
          isNotNull(vaultSavings.lockUntil),
          sql`${vaultSavings.lockUntil} <= ${now.toISOString()}`,
        ),
      )
      .for("update")
      .limit(1);
    if (!beforeClaim) return null;

    const [claimed] = await tx
      .update(vaultSavings)
      .set({ isCompleted: true, isLocked: false, savedAmount: "0.00" })
      .where(
        and(
          eq(vaultSavings.id, vaultId),
          eq(vaultSavings.isCompleted, false),
          eq(vaultSavings.isBroken, false),
          isNotNull(vaultSavings.lockUntil),
          sql`${vaultSavings.lockUntil} <= ${now.toISOString()}`,
        ),
      )
      .returning();

    // Someone else settled it first, or it is not actually due. Either way this
    // pass has no work and no money has moved.
    if (!claimed) return null;

    // From the PRE-CLAIM read — `claimed.savedAmount` is now "0.00". See the note above.
    const payout = Number.parseFloat(beforeClaim.savedAmount);
    if (!Number.isFinite(payout) || payout <= 0) {
      /*
       * An empty vault is legitimately complete — there is nothing to pay out and
       * nothing to reconsider on the next pass. Completing it is the correct
       * terminal state, so the claim above is allowed to stand.
       */
      return null;
    }

    // Resolve the owner's wallet, creating it if absent, then lock it for the
    // rest of the transaction. Same order as withdrawFromVault.
    let [wallet] = await tx.select().from(wallets).where(eq(wallets.userId, claimed.userId));
    if (!wallet) {
      [wallet] = await tx
        .insert(wallets)
        .values({ userId: claimed.userId, balance: "0.00", currency: "NGN" })
        .returning();
    }
    await tx.execute(sql`SELECT id FROM wallets WHERE id = ${wallet.id} FOR UPDATE`);

    const [credited] = await tx
      .update(wallets)
      .set({ balance: sql`${wallets.balance} + ${payout.toFixed(2)}::numeric` })
      .where(eq(wallets.id, wallet.id))
      .returning();

    await tx.insert(transactions).values({
      fromWalletId: null,
      toWalletId: wallet.id,
      amount: payout.toFixed(2),
      type: "vault_maturity",
      status: "completed",
      note: `Vault matured: ${claimed.name}`,
      ...runningBalance(credited.balance, payout.toFixed(2), "CREDIT"),
    });

    return { credited: payout, vault: claimed };
  });
}

/**
 * One sweep pass over every vault that has matured.
 *
 * Selection is an ordinary unlocked read — it only decides which ids to attempt,
 * and the per-vault claim is what actually authorises a payout. A stale or
 * duplicated id here is harmless; the claim will refuse it.
 */
export async function sweepMaturedVaults(
  opts: { now?: Date; batchSize?: number; database?: typeof db } = {},
): Promise<VaultSweepOutcome> {
  const database = opts.database ?? db;
  const now = opts.now ?? new Date();
  const batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;

  const due = await database
    .select({ id: vaultSavings.id })
    .from(vaultSavings)
    .where(
      and(
        eq(vaultSavings.isCompleted, false),
        eq(vaultSavings.isBroken, false),
        isNotNull(vaultSavings.lockUntil),
        sql`${vaultSavings.lockUntil} <= ${now.toISOString()}`,
      ),
    )
    .limit(batchSize);

  const outcome: VaultSweepOutcome = {
    scanned: due.length,
    credited: 0,
    creditedAmount: 0,
    skipped: 0,
    failed: 0,
  };

  for (const { id } of due) {
    try {
      const result = await sweepOneVault(id, { now, database });
      if (result) {
        outcome.credited += 1;
        outcome.creditedAmount += result.credited;
      } else {
        outcome.skipped += 1;
      }
    } catch (err: any) {
      /*
       * The transaction rolled back, so the vault is untouched and still due. Log
       * and carry on: one vault whose owner hit a constraint must not stop the
       * rest of the batch being paid.
       */
      outcome.failed += 1;
      console.error(`[VaultSweep] Vault ${id} failed — claim rolled back, will retry:`, err?.message ?? err);
    }
  }

  return outcome;
}
