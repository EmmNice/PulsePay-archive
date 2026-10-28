import { eq, sql } from "drizzle-orm";
import { users, wallets } from "@workspace/db";
import { db, executeRows } from "../db";
import { rowsOf } from "../dbRows";
import { getControlBool } from "../controls";
import { performInternalTransferTx } from "../transfers/internalCore";
import { executeExternalTransfer, type ExternalTransferDeps } from "../transfers/externalCore";
import {
  classifyFailure,
  failureMessage,
  MAX_LATENESS_MS,
  nextRunAfter,
  occurrenceKeyFor,
  RETRY_AFTER_MS,
  scheduledTransferReference,
  type FailureKind,
  type ScheduleFrequency,
} from "./policy";

/**
 * Pays scheduled transfers that are due.
 *
 * Safety, in order of importance:
 *  - Exactly once. Each payment attempt inserts a run row keyed (schedule, occurrence, attempt)
 *    in the SAME transaction as the money. A second worker, a restart or a retry collides on that
 *    key and rolls back instead of paying again. The schedule row is also locked FOR UPDATE SKIP
 *    LOCKED, so two workers never work the same schedule at once.
 *  - The same rules as a transfer the customer makes by hand: the money moves through
 *    performInternalTransferTx (limits, transfer hold, fee, balance and recipient cap checks).
 *    The customer authorised the schedule with their transaction PIN when they created it.
 *  - Never late by surprise: a run more than MAX_LATENESS_MS overdue is skipped, not paid.
 *  - Failed payments: no money moves. Not enough money is retried once after RETRY_AFTER_MS; any
 *    other failure skips that occurrence. Either way the schedule moves on to its next date.
 *
 * Notifications are returned, not sent, so they go out after the money transaction commits.
 */

export interface ScheduledTransferOutcome {
  scheduleId: number;
  userId: string;
  kind: "internal" | "external";
  toUserId: string | null;
  bankName?: string | null;
  accountNumber?: string | null;
  amount: number;
  status: "succeeded" | "retrying" | "skipped";
  reason?: string;
  reference?: string;
  fee?: number;
  senderNewBalance?: number;
  recipientNewBalance?: number;
  recipientName?: string | null;
  note?: string | null;
  scheduleFinished: boolean;
}

interface ScheduleRow {
  id: number;
  user_id: string;
  kind: "internal" | "external";
  to_user_id: string | null;
  bank_code: string | null;
  bank_name: string | null;
  account_number: string | null;
  account_name: string | null;
  execution_minute: number | null;
  recipient_name: string | null;
  amount: string;
  note: string | null;
  frequency: ScheduleFrequency;
  execution_day: number | null;
  execution_hour: number;
  end_date: string | null;
  next_run_at: Date | string;
  retrying_for: Date | string | null;
}

const asDate = (v: Date | string) => (v instanceof Date ? v : new Date(v));
const isoDate = (v: unknown): string | null =>
  v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);

/** A claimed bank-transfer occurrence, paid after the claim commits (it calls the provider). */
interface DeferredExternal {
  deferred: true;
  scheduleId: number;
  occurrenceKey: string;
  occurrenceAt: Date;
  attempt: number;
  retryAllowed: boolean;
  walletId: number;
  row: ScheduleRow;
  finished: boolean;
}

const noDeps: ExternalTransferDeps = { notifyAdminsTransferNeedsRefund: async () => {} };

export async function runDueScheduledTransfers(
  now: Date = new Date(),
  limit = 50,
  deps: ExternalTransferDeps = noDeps,
): Promise<ScheduledTransferOutcome[]> {
  const due = await executeRows<{ id: number }>(sql`
    SELECT id FROM scheduled_transfers
    WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ${now.toISOString()}::timestamptz
    ORDER BY next_run_at ASC
    LIMIT ${limit}
  `);
  const outcomes: ScheduledTransferOutcome[] = [];
  if (due.length === 0) return outcomes;
  // Read before any money transaction. While transfers are switched off or in maintenance, due
  // payments wait untouched and go when transfers reopen (still subject to MAX_LATENESS_MS).
  const transfersOpen =
    (await getControlBool("transfers_enabled" as never)) && !(await getControlBool("maintenance_mode" as never));
  if (!transfersOpen) return outcomes;
  for (const { id } of due) {
    try {
      const claimed = await runOne(id, now);
      if (!claimed) continue;
      if ("deferred" in claimed) outcomes.push(await payExternal(claimed, now, deps));
      else outcomes.push(claimed);
    } catch (err) {
      // A crash on one schedule must not stop the rest. Nothing was committed for it.
      console.error(`[ScheduledTransfers] schedule ${id} errored; it will be retried on the next tick`, err);
    }
  }
  return outcomes;
}

async function runOne(scheduleId: number, now: Date): Promise<ScheduledTransferOutcome | DeferredExternal | null> {
  return db.transaction(async (tx) => {
    const [row] = rowsOf<ScheduleRow>(
      await tx.execute(sql`
        SELECT * FROM scheduled_transfers
        WHERE id = ${scheduleId} AND status = 'active' AND next_run_at <= ${now.toISOString()}::timestamptz
        FOR UPDATE SKIP LOCKED
      `),
    );
    if (!row) return null; // Another worker has it, or it was paused, cancelled or already paid.

    const runAt = asDate(row.next_run_at);
    // A retry pays the original occurrence; otherwise this slot is the occurrence.
    const occurrenceAt = row.retrying_for ? asDate(row.retrying_for) : runAt;
    const occurrenceKey = occurrenceKeyFor(occurrenceAt);
    const attempt = row.retrying_for ? 2 : 1;
    const amount = Number(row.amount);
    const schedule = {
      frequency: row.frequency,
      executionDay: row.execution_day,
      executionHour: row.execution_hour,
      executionMinute: row.execution_minute ?? 0,
      endDate: isoDate(row.end_date),
    };
    const following = nextRunAfter(schedule, occurrenceAt);

    const base = {
      scheduleId,
      userId: row.user_id,
      kind: row.kind ?? "internal",
      toUserId: row.to_user_id,
      bankName: row.bank_name,
      accountNumber: row.account_number,
      amount,
      recipientName: row.recipient_name,
      note: row.note,
    };

    const record = async (status: "pending" | "succeeded" | "retrying" | "skipped", extra: { reason?: string; reference?: string; fee?: number; transactionId?: number | null }) => {
      const inserted = rowsOf<{ id: number }>(
        await tx.execute(sql`
          INSERT INTO scheduled_transfer_runs (schedule_id, occurrence_key, attempt, scheduled_for, status, amount, fee, transaction_id, reference, reason)
          VALUES (${scheduleId}, ${occurrenceKey}, ${attempt}, ${occurrenceAt.toISOString()}::timestamptz, ${status}, ${amount.toFixed(2)}, ${extra.fee != null ? extra.fee.toFixed(2) : null}, ${extra.transactionId ?? null}, ${extra.reference ?? null}, ${extra.reason ?? null})
          ON CONFLICT (schedule_id, occurrence_key, attempt) DO NOTHING
          RETURNING id
        `),
      );
      // Already recorded: this attempt was handled before. Abort so nothing below can repeat it.
      if (inserted.length === 0) throw new Error("SCHEDULED_RUN_ALREADY_RECORDED");
    };

    const advance = async (status: "pending" | "succeeded" | "retrying" | "skipped", message: string, retry: boolean) => {
      const nextRunAt = retry ? new Date(now.getTime() + RETRY_AFTER_MS) : following;
      const finished = !retry && !nextRunAt;
      await tx.execute(sql`
        UPDATE scheduled_transfers SET
          next_run_at = ${nextRunAt ? nextRunAt.toISOString() : null}::timestamptz,
          retrying_for = ${retry ? occurrenceAt.toISOString() : null}::timestamptz,
          status = ${finished ? "completed" : "active"},
          runs_succeeded = runs_succeeded + ${status === "succeeded" ? 1 : 0},
          last_run_at = ${now.toISOString()}::timestamptz,
          last_outcome = ${status},
          last_message = ${message},
          updated_at = now()
        WHERE id = ${scheduleId}
      `);
      return finished;
    };

    const skip = async (kind: FailureKind, detail?: string) => {
      const reason = failureMessage(kind, detail);
      const retry = kind === "insufficient_funds" && attempt === 1 && (following === null || following.getTime() - now.getTime() > RETRY_AFTER_MS);
      await record(retry ? "retrying" : "skipped", { reason });
      const finished = await advance(retry ? "retrying" : "skipped", reason, retry);
      return { ...base, status: retry ? ("retrying" as const) : ("skipped" as const), reason, scheduleFinished: finished };
    };

    if (now.getTime() - runAt.getTime() > MAX_LATENESS_MS) {
      return skip("error", "It was too late to send it on time, so we did not send it.");
    }

    const [sender] = await tx.select({ isSuspended: users.isSuspended }).from(users).where(eq(users.id, row.user_id));
    if (!sender || sender.isSuspended) return skip("account");

    const [senderWallet] = await tx.select({ id: wallets.id }).from(wallets).where(eq(wallets.userId, row.user_id));
    if (!senderWallet) return skip("account");

    if (row.kind === "external") {
      // Claim the occurrence and move the schedule on, then pay after this commits: a bank
      // transfer calls the provider, which must never happen inside a database transaction.
      // The claim (a 'pending' run row) is what stops a second worker paying it again.
      await record("pending", {});
      const finished = await advance("pending", "Sending", false);
      return {
        deferred: true as const,
        scheduleId,
        occurrenceKey,
        occurrenceAt,
        attempt,
        retryAllowed: attempt === 1 && (following === null || following.getTime() - now.getTime() > RETRY_AFTER_MS),
        walletId: senderWallet.id,
        row,
        finished,
      };
    }

    const [recipientWallet] = await tx.select({ id: wallets.id }).from(wallets).where(eq(wallets.userId, row.to_user_id!));
    if (!recipientWallet) return skip("recipient");

    // The money moves in a savepoint, so a refused payment rolls back alone and the run row
    // recording the refusal still commits.
    try {
      const moved = await tx.transaction((inner) =>
        performInternalTransferTx(inner, {
          senderId: row.user_id,
          senderWalletId: senderWallet.id,
          recipientWalletId: recipientWallet.id,
          amount,
          note: row.note || "Scheduled transfer",
        }),
      );
      const reference = moved.reference || scheduledTransferReference(scheduleId, occurrenceKey);
      await record("succeeded", { reference, fee: moved.fee, transactionId: moved.transactionId });
      const finished = await advance("succeeded", "Sent", false);
      return {
        ...base,
        status: "succeeded" as const,
        reference,
        fee: moved.fee,
        senderNewBalance: moved.senderNewBalance,
        recipientNewBalance: moved.recipientNewBalance,
        scheduleFinished: finished,
      };
    } catch (err) {
      if ((err as Error)?.message === "SCHEDULED_RUN_ALREADY_RECORDED") throw err;
      const kind = classifyFailure(err);
      const detail = (err as { rejection?: { message?: string } })?.rejection?.message;
      if (kind === "error") console.error(`[ScheduledTransfers] schedule ${scheduleId} payment failed`, err);
      return skip(kind, detail);
    }
  });
}

/** Pays a claimed bank-transfer occurrence and records how it went. */
async function payExternal(c: DeferredExternal, now: Date, deps: ExternalTransferDeps): Promise<ScheduledTransferOutcome> {
  const { row } = c;
  const amount = Number(row.amount);
  const base = {
    scheduleId: c.scheduleId,
    userId: row.user_id,
    kind: "external" as const,
    toUserId: null,
    bankName: row.bank_name,
    accountNumber: row.account_number,
    amount,
    recipientName: row.account_name ?? row.recipient_name,
    note: row.note,
  };
  const finishRun = async (status: "succeeded" | "retrying" | "skipped" | "failed", extra: { reason?: string; reference?: string | null; fee?: number; transactionId?: number | null }) => {
    await db.execute(sql`
      UPDATE scheduled_transfer_runs SET status = ${status}, reason = ${extra.reason ?? null}, reference = ${extra.reference ?? null},
        fee = ${extra.fee != null ? extra.fee.toFixed(2) : null}, transaction_id = ${extra.transactionId ?? null}
      WHERE schedule_id = ${c.scheduleId} AND occurrence_key = ${c.occurrenceKey} AND attempt = ${c.attempt}
    `);
  };
  const noteOnSchedule = async (outcome: string, message: string, succeeded: boolean) => {
    await db.execute(sql`
      UPDATE scheduled_transfers SET last_outcome = ${outcome}, last_message = ${message},
        runs_succeeded = runs_succeeded + ${succeeded ? 1 : 0}, updated_at = now()
      WHERE id = ${c.scheduleId}
    `);
  };

  try {
    const sent = await executeExternalTransfer(
      {
        userId: row.user_id,
        walletId: c.walletId,
        amount,
        bankCode: row.bank_code!,
        bankName: row.bank_name ?? "",
        accountNumber: row.account_number!,
        accountName: row.account_name!,
        narration: row.note || "Scheduled transfer",
      },
      deps,
    );
    const reference = sent.transfer.publicReference ?? sent.ledgerRowReference ?? null;
    if (sent.settled === "failed") {
      const reason = "The receiving bank refused it, so the money was returned to your wallet.";
      await finishRun("failed", { reason, reference, fee: sent.fee, transactionId: sent.ledgerTxId });
      await noteOnSchedule("skipped", reason, false);
      return { ...base, status: "skipped", reason, reference: reference ?? undefined, scheduleFinished: c.finished };
    }
    await finishRun("succeeded", { reference, fee: sent.fee, transactionId: sent.ledgerTxId });
    await noteOnSchedule("succeeded", sent.settled === "completed" ? "Sent" : "Sent, confirming with the bank", true);
    return { ...base, status: "succeeded", reference: reference ?? undefined, fee: sent.fee, scheduleFinished: c.finished };
  } catch (err) {
    // Thrown before any money moved: limits, hold or not enough money.
    const kind = classifyFailure(err);
    const reason = failureMessage(kind, (err as { rejection?: { message?: string } })?.rejection?.message);
    if (kind === "error") console.error(`[ScheduledTransfers] bank schedule ${c.scheduleId} payment failed`, err);
    if (kind === "insufficient_funds" && c.retryAllowed) {
      await finishRun("retrying", { reason });
      await db.execute(sql`
        UPDATE scheduled_transfers SET status = 'active', next_run_at = ${new Date(now.getTime() + RETRY_AFTER_MS).toISOString()}::timestamptz,
          retrying_for = ${c.occurrenceAt.toISOString()}::timestamptz, last_outcome = 'retrying', last_message = ${reason}, updated_at = now()
        WHERE id = ${c.scheduleId} AND status IN ('active', 'completed')
      `);
      return { ...base, status: "retrying", reason, scheduleFinished: false };
    }
    await finishRun("skipped", { reason });
    await noteOnSchedule("skipped", reason, false);
    return { ...base, status: "skipped", reason, scheduleFinished: c.finished };
  }
}
