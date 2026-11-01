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
import { assertNoSecurityRestrictionTx } from "../security/restriction.js";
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

const BATCH_SIZE = 50;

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
  walletBalanceKobo?: number;
  vaultName?: string;
  transactionId?: number;
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "23505";
}

export async function runOneOccurrence(
  scheduleId: number,
  now: Date = new Date(),
): Promise<AutoFundOutcome | null> {
  try {
    return await db.transaction(async (tx) => {
      const [schedule] = await tx
        .select()
        .from(vaultAutoFundSchedules)
        .where(eq(vaultAutoFundSchedules.id, scheduleId))
        .for("update", { skipLocked: true });

      if (!schedule) return null;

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

      const advanceOnly = async () => {
        await tx
          .update(vaultAutoFundSchedules)
          .set({ nextRunAt, updatedAt: new Date() })
          .where(eq(vaultAutoFundSchedules.id, schedule.id));
      };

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

      if (isPastEndDate(schedule.endDate, scheduledFor)) {
        return await recordSkip("past_end_date", true);
      }

      if (!isWithinCatchupWindow(scheduledFor, now)) {
        await advanceOnly();
        return null;
      }

      const [vault] = await tx
        .select()
        .from(vaultSavings)
        .where(eq(vaultSavings.id, schedule.vaultId))
        .for("update");

      if (!vault || vault.isBroken) {
        return await recordSkip("vault_cancelled", true);
      }
      if (vault.isCompleted) {
        return await recordSkip("vault_completed", true);
      }

      const amountNaira = koboToNumber(amountKobo);
      const amountText = amountNaira.toFixed(2);

      // Security restriction (src/security/): no automatic money movement while it is set. Throwing
      // rolls back and leaves the occurrence due, so the runner logs it and nothing is recorded or sent.
      await assertNoSecurityRestrictionTx(tx, { walletId: schedule.walletId });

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

      const [ledgerRow] = await tx
        .insert(transactions)
        .values({
          fromWalletId: schedule.walletId,
          toWalletId: null,
          amount: amountText,
          type: "vault_deposit",
          status: "completed",
          note: `Scheduled vault transfer to ${vault.name}`,
          gatewayTransactionReference: autoFundReference(schedule.id, occurrenceKey),
          ...runningBalance(debited[0].balance, amountText, "DEBIT"),
        })
        .returning({ id: transactions.id });

      const [creditedVault] = await tx
        .update(vaultSavings)
        .set({ savedAmount: sql`${vaultSavings.savedAmount} + ${amountText}::numeric` })
        .where(eq(vaultSavings.id, schedule.vaultId))
        .returning();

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
    if (isUniqueViolation(err)) return null;
    throw err;
  }
}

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
        console.error(
          `[VaultAutoFund] schedule ${id} failed:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
  }

  return outcomes;
}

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
        sql`${vaultAutoFundSchedules.status} <> ${AUTOFUND_CANCELLED}`,
      ),
    )
    .returning({ id: vaultAutoFundSchedules.id });
  return stopped.length;
}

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

export function autoFundAmountText(amountKobo: number): string {
  return fromKobo(amountKobo);
}

export type { VaultAutoFundSchedule };
