import { and, eq, lte, sql } from "drizzle-orm";
import {
  transactions,
  vaultAutoFundOccurrences,
  vaultAutoFundSchedules,
  vaultSavings,
  wallets,
  type VaultAutoFundSchedule,
} from "@workspace/db";
import { db } from "../db.js";
import { fromKobo, koboToNumber, runningBalance, toKobo } from "../money.js";
import {
  AUTOFUND_ACTIVE,
  AUTOFUND_CANCELLED,
  AUTOFUND_PAUSED,
  autoFundReference,
  firstOccurrenceAtOrAfter,
  isPastEndDate,
  isWithinCatchupWindow,
  nextOccurrenceAfter,
  OCCURRENCE_FUNDED,
  OCCURRENCE_INSUFFICIENT,
  OCCURRENCE_SKIPPED,
  occurrenceKeyFor,
  type SkipReason,
} from "./autoFundPolicy.js";

/**
 * The auto-fund engine: move a fixed amount from wallet to vault, on a cadence, exactly once.
 *
 * ## The one property everything here is arranged around
 *
 * **A scheduled occurrence executes at most once, whatever happens to the process running it.**
 *
 * Not "usually once". The failure this must survive is not an exotic one — it is a container being
 * replaced mid-transaction, which happens on every deploy. The arrangement:
 *
 *   1. The debit, the vault credit, the ledger row, the occurrence row and the `nextRunAt` advance
 *      all happen in ONE `db.transaction`. There is no instant at which money has moved and the
 *      bookkeeping has not, so there is no state a crash can leave behind that a retry would
 *      misread.
 *   2. The occurrence row carries `UNIQUE (schedule_id, occurrence_key)`, and the key is DERIVED
 *      from the scheduled instant. A retry recomputes the same key and the insert fails. It does not
 *      need to remember anything, which is the point — a mechanism that depends on the retrying
 *      process knowing what the crashed one did is not a guarantee.
 *   3. The ledger row carries `VAULT-AF-<scheduleId>-<key>` in `gatewayTransactionReference`, under
 *      the partial unique index `uniq_vault_autofund_ref`. So even a future code path that wrote a
 *      transaction without an occurrence row could not double-move money.
 *
 * Two independent constraints for one property, deliberately, and the same belt-and-braces shape the
 * bill-refund path uses. Either alone would do; both means a mistake in one is not a double debit.
 *
 * ## Why the money is moved inline instead of through `storage.debitWallet`
 *
 * This is the part that most deserves scrutiny, because `storage.ts` says in as many words that
 * every money path should go through `debitWallet` / `creditWallet`.
 *
 * `debitWallet` opens its OWN transaction and takes no `tx` parameter (only `creditWallet` does).
 * Calling it from here would put the debit in a different transaction from the occurrence row — and
 * that is precisely the gap this feature cannot have: a crash between the two would leave a wallet
 * debited with no occurrence recorded, and the next pass would recompute the same key, find no row,
 * and debit again. Atomicity with the bookkeeping is not a preference here, it is the guarantee.
 *
 * So this follows the established exception rather than inventing one. `routes.ts`'s vault deposit,
 * `vault/settle.ts` and `vault/sweep.ts` all inline the same shape for the same reason, and
 * `sweep.ts`'s docblock records that it was MOVED off `storage.creditWallet` deliberately so the
 * claim and the credit could be one transaction.
 *
 * What "inline" must not mean is different semantics, so the shape is copied exactly:
 *
 *   - `SELECT id FROM wallets WHERE id = ? FOR UPDATE` — the row lock, before anything is read for a
 *     decision.
 *   - The overdraft guard is the `WHERE ... AND balance >= amount` on the UPDATE itself, not an
 *     `if` on a previously-read balance. A read-then-write would be a TOCTOU race against a
 *     concurrent transfer, and zero rows updated is how insufficiency is detected.
 *   - `runningBalance(...)` from `money.ts` for the ledger snapshot, so the before/after figures are
 *     computed by the same exact-kobo helper as every other ledger row rather than by arithmetic
 *     written here.
 *
 * Unifying the four inline copies into one shared primitive is worth doing and is not this change:
 * it would touch three existing money paths, and doing it in the same commit as a new feature makes
 * both harder to review.
 *
 * ## Why status is re-read INSIDE the transaction
 *
 * The claim selects schedules that were active and due. By the time the transaction is open the
 * customer may have cancelled the vault, and a queued occurrence must not fund a cancelled vault —
 * that requirement is explicit. Checking at claim time only would leave a window measured in
 * whatever the previous iteration took.
 *
 * So the vault and the schedule are both re-read under the lock, and the occurrence is recorded as
 * `skipped` with a reason. A skip still writes a row: "nothing happened and here is why" is what
 * distinguishes a working schedule from a broken worker, and it consumes the occurrence key so the
 * decision is not revisited.
 */

/** One pass claims at most this many schedules. */
const BATCH_SIZE = 50;

/** And makes at most this many passes, so one run cannot spin for ever. */
const MAX_BATCHES_PER_RUN = 20;

export interface AutoFundOutcome {
  scheduleId: number;
  vaultId: number;
  userId: string;
  occurrenceKey: string;
  scheduledFor: Date;
  amountKobo: number;
  status: typeof OCCURRENCE_FUNDED | typeof OCCURRENCE_INSUFFICIENT | typeof OCCURRENCE_SKIPPED;
  skipReason?: SkipReason;
  /** What the wallet held when there was not enough. The evidence behind the customer's notice. */
  walletBalanceKobo?: number;
  vaultName?: string;
  transactionId?: number;
}

/**
 * Postgres unique-violation. `23505` means another worker recorded this occurrence first.
 *
 * Recognised rather than treated as an error, because under concurrency it is the CORRECT outcome and
 * the whole reason the constraint exists. Logging it as a failure would train an operator to ignore
 * the log line that proves the guarantee is working.
 */
function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "23505";
}

/**
 * Attempt the single occurrence a schedule is currently due for.
 *
 * Returns `null` when there was nothing to do — another worker got there first, or the row stopped
 * being due between the claim and the transaction. Never throws for an expected outcome; a thrown
 * error here means something genuinely unexpected and the caller logs and continues to the next
 * schedule.
 */
export async function runOneOccurrence(
  scheduleId: number,
  now: Date = new Date(),
): Promise<AutoFundOutcome | null> {
  try {
    return await db.transaction(async (tx) => {
      /*
       * Re-read the schedule under a row lock. `skipLocked` so a second worker holding this row
       * moves on rather than queueing behind it — the queue would only serve to make two workers do
       * the same occurrence in sequence, and the unique index would reject the second anyway.
       */
      const [schedule] = await tx
        .select()
        .from(vaultAutoFundSchedules)
        .where(eq(vaultAutoFundSchedules.id, scheduleId))
        .for("update", { skipLocked: true });

      if (!schedule) return null;

      /*
       * Still due, still active? The claim said so, but that was outside this transaction. A pause
       * or an edit that landed in between makes this row not-ours, and the correct response is to
       * leave it completely alone — including its `nextRunAt`, which the editing request has already
       * recomputed from the new cadence.
       */
      if (schedule.status !== AUTOFUND_ACTIVE) return null;
      if (schedule.nextRunAt.getTime() > now.getTime()) return null;

      const scheduledFor = schedule.nextRunAt;
      const occurrenceKey = occurrenceKeyFor(scheduledFor);
      const amountKobo = schedule.amountKobo;
      const cadence = {
        frequency: schedule.frequency as "daily" | "weekly" | "monthly",
        executionDay: schedule.executionDay,
        executionHour: schedule.executionHour,
        executionMinute: schedule.executionMinute,
      };
      const nextRunAt = nextOccurrenceAfter(cadence, scheduledFor);

      /** Advance the cadence without moving money, and without consuming an occurrence key. */
      const advanceOnly = async () => {
        await tx
          .update(vaultAutoFundSchedules)
          .set({ nextRunAt, updatedAt: new Date() })
          .where(eq(vaultAutoFundSchedules.id, schedule.id));
      };

      /**
       * Record a decision that moved nothing, and stop the schedule when the reason is terminal.
       *
       * The occurrence row is written for the same reason a funded one is: it is the record the
       * customer and an operator read, and inserting it consumes the key so the decision cannot be
       * revisited at a different balance later.
       */
      const recordSkip = async (reason: SkipReason, terminal: boolean) => {
        await tx.insert(vaultAutoFundOccurrences).values({
          scheduleId: schedule.id,
          vaultId: schedule.vaultId,
          userId: schedule.userId,
          walletId: schedule.walletId,
          occurrenceKey,
          scheduledFor,
          amountKobo,
          status: OCCURRENCE_SKIPPED,
          skipReason: reason,
          reference: autoFundReference(schedule.id, occurrenceKey),
        });
        if (terminal) {
          await tx
            .update(vaultAutoFundSchedules)
            .set({
              status: AUTOFUND_CANCELLED,
              cancelledReason: reason,
              lastRunAt: now,
              updatedAt: new Date(),
            })
            .where(eq(vaultAutoFundSchedules.id, schedule.id));
        } else {
          await tx
            .update(vaultAutoFundSchedules)
            .set({ nextRunAt, lastRunAt: now, updatedAt: new Date() })
            .where(eq(vaultAutoFundSchedules.id, schedule.id));
        }
        return {
          scheduleId: schedule.id,
          vaultId: schedule.vaultId,
          userId: schedule.userId,
          occurrenceKey,
          scheduledFor,
          amountKobo,
          status: OCCURRENCE_SKIPPED as typeof OCCURRENCE_SKIPPED,
          skipReason: reason,
        };
      };

      /*
       * Past the customer's end date. Terminal: the schedule has done its job and stopping it is not
       * a failure. Compared against the scheduled instant, so a late worker still honours the final
       * contribution — see `isPastEndDate`.
       */
      if (isPastEndDate(schedule.endDate, scheduledFor)) {
        return await recordSkip("past_end_date", true);
      }

      /*
       * Too far behind to be worth running.
       *
       * A worker down for two days would otherwise fire two days of daily occurrences in one pass,
       * and several debits landing together is indistinguishable from a bug to the person whose
       * balance it empties. Advance silently — no occurrence row, because nothing was DECIDED about
       * this date, the system simply was not there for it.
       */
      if (!isWithinCatchupWindow(scheduledFor, now)) {
        await advanceOnly();
        return null;
      }

      /*
       * ── THE VAULT STATE CHECK, UNDER THE LOCK ─────────────────────────────────
       *
       * The requirement is explicit: a cancelled vault can never receive an automatic debit, even if
       * an occurrence was already queued for it. `vault_savings` has no status column — closure is
       * `isBroken`, and a met target is `isCompleted` — so both are read here.
       *
       * Locked, because the customer cancelling the vault and this worker funding it are exactly the
       * two transactions that must not interleave.
       */
      const [vault] = await tx
        .select()
        .from(vaultSavings)
        .where(eq(vaultSavings.id, schedule.vaultId))
        .for("update");

      if (!vault || vault.isBroken) {
        /*
         * Terminal. The vault is gone, so there is nothing for a future occurrence to fund and
         * leaving the schedule active would mean re-deciding this every cadence for ever.
         */
        return await recordSkip("vault_cancelled", true);
      }
      if (vault.isCompleted) {
        /*
         * The target is met. Also terminal, and this one is a judgement worth stating: continuing to
         * debit a customer into a vault that has reached the amount they asked for would be taking
         * money for no stated purpose. If they want more, the target is theirs to raise.
         */
        return await recordSkip("vault_completed", true);
      }

      const amountNaira = koboToNumber(amountKobo);
      const amountText = amountNaira.toFixed(2);

      /*
       * Lock the wallet, then move money with the guard IN the UPDATE.
       *
       * `balance >= amount` as a WHERE clause rather than an `if` on a read value: a concurrent
       * transfer could spend the difference between the read and the write, and zero rows updated is
       * how that is detected. This is the same construction as `storage.debitWallet`.
       */
      await tx.execute(sql`SELECT id FROM wallets WHERE id = ${schedule.walletId} FOR UPDATE`);

      const debited = await tx
        .update(wallets)
        .set({ balance: sql`${wallets.balance} - ${amountText}::numeric` })
        .where(
          and(
            eq(wallets.id, schedule.walletId),
            sql`${wallets.balance} >= ${amountText}::numeric`,
          ),
        )
        .returning();

      if (debited.length === 0) {
        /*
         * ── INSUFFICIENT FUNDS: MOVE NOTHING ──────────────────────────────────
         *
         * Not a partial debit, not a smaller amount, not a retry later in the day at a different
         * balance. The customer configured a fixed contribution and a half one would be a figure
         * they never chose appearing in their budget.
         *
         * The balance is read here purely to tell them what happened. It is read AFTER the failed
         * update and under the same lock, so it is the balance the decision was actually made
         * against rather than a later one.
         */
        const [current] = await tx
          .select({ balance: wallets.balance })
          .from(wallets)
          .where(eq(wallets.id, schedule.walletId));

        await tx.insert(vaultAutoFundOccurrences).values({
          scheduleId: schedule.id,
          vaultId: schedule.vaultId,
          userId: schedule.userId,
          walletId: schedule.walletId,
          occurrenceKey,
          scheduledFor,
          amountKobo,
          status: OCCURRENCE_INSUFFICIENT,
          reference: autoFundReference(schedule.id, occurrenceKey),
          walletBalanceKobo: current ? toKobo(current.balance) : 0,
        });

        /*
         * The schedule stays ACTIVE and moves to its next slot. A missed contribution is not a
         * broken schedule — this is a budgeting tool, and the next payday is the whole point. There
         * is deliberately no dunning ladder: `subscriptions` retries because a merchant is owed
         * money and access depends on it, whereas nobody is owed anything here and a retry an hour
         * later would debit at a moment the customer did not choose.
         */
        await tx
          .update(vaultAutoFundSchedules)
          .set({ nextRunAt, lastRunAt: now, updatedAt: new Date() })
          .where(eq(vaultAutoFundSchedules.id, schedule.id));

        return {
          scheduleId: schedule.id,
          vaultId: schedule.vaultId,
          userId: schedule.userId,
          occurrenceKey,
          scheduledFor,
          amountKobo,
          status: OCCURRENCE_INSUFFICIENT as typeof OCCURRENCE_INSUFFICIENT,
          walletBalanceKobo: current ? toKobo(current.balance) : 0,
          vaultName: vault.name,
        };
      }

      /*
       * The ledger row. `gatewayTransactionReference` carries the deterministic reference, which is
       * what `uniq_vault_autofund_ref` enforces — so this insert is the second of the two independent
       * duplicate guards, not merely bookkeeping.
       */
      const [ledgerRow] = await tx
        .insert(transactions)
        .values({
          fromWalletId: schedule.walletId,
          toWalletId: null,
          amount: amountText,
          type: "vault_deposit",
          status: "completed",
          /*
           * This narration is printed on the customer's transaction detail screen and on the
           * receipt, so it is written as a statement narration rather than as the name of the
           * job that produced it. It read `Auto-fund to vault: rent` — an internal label, a
           * hyphenated verb and a colon, which is how a log line looks, not a bank statement.
           */
          note: `Scheduled vault transfer to ${vault.name}`,
          gatewayTransactionReference: autoFundReference(schedule.id, occurrenceKey),
          ...runningBalance(debited[0].balance, amountText, "DEBIT"),
        })
        .returning({ id: transactions.id });

      /*
       * Credit the vault. `saved_amount + amount` in SQL rather than a value computed here, so two
       * transactions cannot both read the old figure and write the same sum — the vault row is
       * already locked above, and this keeps the arithmetic in one place regardless.
       */
      const [creditedVault] = await tx
        .update(vaultSavings)
        .set({ savedAmount: sql`${vaultSavings.savedAmount} + ${amountText}::numeric` })
        .where(eq(vaultSavings.id, schedule.vaultId))
        .returning();

      /*
       * Auto-complete on reaching the target, matching what the manual deposit route does. Without
       * it an auto-funded vault would sail past its target while a hand-funded one stopped, and the
       * `vault_completed` skip above would never fire.
       */
      if (
        creditedVault &&
        toKobo(creditedVault.savedAmount) >= toKobo(creditedVault.targetAmount) &&
        !creditedVault.isCompleted
      ) {
        await tx
          .update(vaultSavings)
          .set({ isCompleted: true })
          .where(eq(vaultSavings.id, schedule.vaultId));
      }

      /* THE once-only insert. A duplicate raises 23505 and rolls back everything above. */
      await tx.insert(vaultAutoFundOccurrences).values({
        scheduleId: schedule.id,
        vaultId: schedule.vaultId,
        userId: schedule.userId,
        walletId: schedule.walletId,
        occurrenceKey,
        scheduledFor,
        amountKobo,
        status: OCCURRENCE_FUNDED,
        transactionId: ledgerRow.id,
        reference: autoFundReference(schedule.id, occurrenceKey),
      });

      await tx
        .update(vaultAutoFundSchedules)
        .set({ nextRunAt, lastRunAt: now, updatedAt: new Date() })
        .where(eq(vaultAutoFundSchedules.id, schedule.id));

      return {
        scheduleId: schedule.id,
        vaultId: schedule.vaultId,
        userId: schedule.userId,
        occurrenceKey,
        scheduledFor,
        amountKobo,
        status: OCCURRENCE_FUNDED as typeof OCCURRENCE_FUNDED,
        vaultName: vault.name,
        transactionId: ledgerRow.id,
      };
    });
  } catch (err) {
    /*
     * A unique violation is the guarantee working, not a fault: another worker recorded this
     * occurrence and this transaction rolled back with no money moved. Returning `null` reports
     * "nothing for me to do", which is exactly what happened.
     */
    if (isUniqueViolation(err)) return null;
    throw err;
  }
}

/**
 * Which schedules are due.
 *
 * An ordinary unlocked read: it only decides which ids to ATTEMPT, and `runOneOccurrence` re-reads
 * and locks each one before it authorises anything. A stale or duplicated id here is harmless, which
 * is the same division of responsibility `settleDuePayouts` and `sweepMaturedVaults` use.
 */
export async function claimDueScheduleIds(now: Date, limit = BATCH_SIZE): Promise<number[]> {
  const rows = await db
    .select({ id: vaultAutoFundSchedules.id })
    .from(vaultAutoFundSchedules)
    .where(
      and(
        eq(vaultAutoFundSchedules.status, AUTOFUND_ACTIVE),
        lte(vaultAutoFundSchedules.nextRunAt, now),
      ),
    )
    .orderBy(vaultAutoFundSchedules.nextRunAt)
    .limit(limit);
  return rows.map((r) => r.id);
}

/**
 * One pass over everything currently due.
 *
 * Batched with a `seen` set, borrowed from `processSubscriptionQueue`: a schedule whose `nextRunAt`
 * this pass has just moved forward could otherwise be selected again by the next batch — a daily
 * schedule advanced by a day is not due, but one whose advance was refused (another worker holds it)
 * still is, and without `seen` the loop would keep re-selecting it until `MAX_BATCHES_PER_RUN` ran
 * out.
 *
 * Returns the outcomes so the caller can notify. Notifications are deliberately NOT sent from here:
 * they belong outside the money transaction, and `notifyUser`'s own docblock says so.
 */
export async function runDueAutoFunding(now: Date = new Date()): Promise<AutoFundOutcome[]> {
  const outcomes: AutoFundOutcome[] = [];
  const seen = new Set<number>();

  for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch++) {
    const ids = (await claimDueScheduleIds(now)).filter((id) => !seen.has(id));
    if (ids.length === 0) break;

    for (const id of ids) {
      seen.add(id);
      try {
        const outcome = await runOneOccurrence(id, now);
        if (outcome) outcomes.push(outcome);
      } catch (err) {
        /*
         * Per-schedule containment. One customer's schedule failing must not stop every other
         * customer's, and the transaction has already rolled back so the row is still due and will
         * be retried on the next pass — the same posture as `settleDuePayouts`.
         */
        console.error(
          `[VaultAutoFund] schedule ${id} failed:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
  }

  return outcomes;
}

/**
 * Stop every live schedule for a vault. Called when the vault is cancelled or closed.
 *
 * ## Why this exists as well as the check inside the transaction
 *
 * The engine already refuses to fund a cancelled vault, so this is not what makes the requirement
 * true — it is what makes the system honest. Without it a cancelled vault keeps a schedule that says
 * "active" and shows the customer a next funding date that will never happen, and the worker
 * re-decides the same skip every cadence for ever.
 *
 * Takes a transaction, because the caller is cancelling the vault and the two must commit together.
 * A vault closed with its schedule still live is the exact state this is preventing.
 */
export async function deactivateSchedulesForVault(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  vaultId: number,
  reason: SkipReason,
): Promise<number> {
  const stopped = await tx
    .update(vaultAutoFundSchedules)
    .set({
      status: AUTOFUND_CANCELLED,
      cancelledReason: reason,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(vaultAutoFundSchedules.vaultId, vaultId),
        /*
         * `<> cancelled` rather than `= active`, so a PAUSED schedule is stopped too. A paused
         * schedule on a closed vault is a resume button that would debit into nothing.
         */
        sql`${vaultAutoFundSchedules.status} <> ${AUTOFUND_CANCELLED}`,
      ),
    )
    .returning({ id: vaultAutoFundSchedules.id });
  return stopped.length;
}

/**
 * Bring back the schedules that a vault's closure stopped, when that closure is undone.
 *
 * A withdrawal is cancellable for thirty minutes, and cancelling it restores the vault — clears
 * `isBroken`, puts the principal back. Without this the customer's funding schedule would be
 * collateral damage of a withdrawal they changed their mind about, and they would have to rebuild it
 * from memory.
 *
 * ## Restored PAUSED, not active, and that is the important part
 *
 * The symmetric-looking choice is to set it back to `active`, and it is the wrong one. This runs on
 * a path where the customer has just withdrawn everything and then reversed it — a moment of
 * changing their mind about money — and silently resuming automatic debits on the strength of an
 * inference would be the system deciding to spend for them. Paused keeps every setting they
 * configured and asks one tap before anything moves.
 *
 * It also sidesteps a fidelity problem honestly: `deactivateSchedulesForVault` stops active AND
 * paused schedules, and the pre-closure status is not recorded anywhere, so `active` would be a
 * guess that is wrong for anyone who had paused theirs. Paused is wrong for nobody in a way that
 * costs them money.
 *
 * Scoped to `cancelled_reason = 'vault_cancelled'`, so a schedule the customer cancelled themselves,
 * or one stopped because the vault hit its target, is left alone.
 */
export async function reinstateSchedulesForVault(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  vaultId: number,
  now: Date = new Date(),
): Promise<number> {
  const candidates = await tx
    .select()
    .from(vaultAutoFundSchedules)
    .where(
      and(
        eq(vaultAutoFundSchedules.vaultId, vaultId),
        eq(vaultAutoFundSchedules.status, AUTOFUND_CANCELLED),
        eq(vaultAutoFundSchedules.cancelledReason, "vault_cancelled"),
      ),
    );

  let reinstated = 0;
  for (const schedule of candidates) {
    /*
     * Recompute `nextRunAt` from now rather than restoring the stale one. The old value is in the
     * past — the vault was closed for a while — and a resumed schedule carrying a past due date
     * would fire the moment it was un-paused, which is not what "resume" should mean.
     */
    const nextRunAt = firstOccurrenceAtOrAfter(
      {
        frequency: schedule.frequency as "daily" | "weekly" | "monthly",
        executionDay: schedule.executionDay,
        executionHour: schedule.executionHour,
        executionMinute: schedule.executionMinute,
      },
      now,
    );
    await tx
      .update(vaultAutoFundSchedules)
      .set({
        status: AUTOFUND_PAUSED,
        cancelledReason: null,
        nextRunAt,
        updatedAt: new Date(),
      })
      .where(eq(vaultAutoFundSchedules.id, schedule.id));
    reinstated++;
  }
  return reinstated;
}

/** Naira text for a kobo integer, for copy. Kept here so no caller does the conversion by hand. */
export function autoFundAmountText(amountKobo: number): string {
  return fromKobo(amountKobo);
}

export type { VaultAutoFundSchedule };
