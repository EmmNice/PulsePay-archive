// Auto Fund configuration: create, edit, pause, resume and cancel, keeping every past version.
//
// Each change writes a row to `vault_auto_fund_config_versions` in the same transaction as the
// schedule change, so the schedule and its history cannot disagree. Past configurations must come
// from these rows, not be inferred from occurrences. The Vault screen and Fin both call this module
// so validation is identical.
// This module moves no money: it never touches a balance or ledger row or calls `autoFund.ts`.
// The debit happens later in the cron worker. See fin/actionSafety.ts for the test that enforces this.

import { and, desc, eq, isNull, sql } from "drizzle-orm";

import {
  vaultAutoFundConfigVersions,
  vaultAutoFundSchedules,
  vaultSavings,
  type VaultAutoFundConfigVersion,
  type VaultAutoFundSchedule,
} from "@workspace/db";

import { db } from "../db.js";
import {
  AUTOFUND_ACTIVE,
  AUTOFUND_CANCELLED,
  AUTOFUND_PAUSED,
  FLEXIBLE_VAULT_AUTOFUND_MESSAGE,
  firstOccurrenceAtOrAfter,
  validateCadence,
  vaultAcceptsNewAutoFund,
  type CadenceInput,
} from "./autoFundPolicy.js";

/** Any drizzle executor: the live `db` or a transaction handle. */
type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

export type ConfigChangeReason =
  | "created"
  | "amount_changed"
  | "cadence_changed"
  | "schedule_changed"
  | "end_date_changed"
  | "paused"
  | "resumed"
  | "cancelled";

/**
 * Who made the change. `customer:fin` is kept distinct from `customer` so a disputed schedule
 * shows whether it was set on the Vault screen or confirmed in Fin.
 */
export type ConfigActor = "customer" | "customer:fin" | `admin:${string}` | `system:${string}`;

export class AutoFundConfigError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "AutoFundConfigError";
    this.status = status;
  }
}

/** Close the open version and write the new one, so there is never more than one open version. */
async function writeConfigVersion(
  tx: Executor,
  params: {
    schedule: VaultAutoFundSchedule;
    changeReason: ConfigChangeReason;
    changedBy: ConfigActor;
    at: Date;
  },
): Promise<void> {
  const { schedule, at } = params;

  await tx
    .update(vaultAutoFundConfigVersions)
    .set({ effectiveTo: at })
    .where(
      and(
        eq(vaultAutoFundConfigVersions.scheduleId, schedule.id),
        isNull(vaultAutoFundConfigVersions.effectiveTo),
      ),
    );

  await tx.insert(vaultAutoFundConfigVersions).values({
    scheduleId: schedule.id,
    vaultId: schedule.vaultId,
    userId: schedule.userId,
    walletId: schedule.walletId,
    amountKobo: schedule.amountKobo,
    frequency: schedule.frequency,
    executionDay: schedule.executionDay ?? null,
    executionHour: schedule.executionHour,
    executionMinute: schedule.executionMinute,
    startDate: schedule.startDate,
    endDate: schedule.endDate ?? null,
    status: schedule.status,
    effectiveFrom: at,
    effectiveTo: null,
    changeReason: params.changeReason,
    changedBy: params.changedBy,
  });
}

/**
 * Name what changed, for the history row.
 * Amount is checked first because customers who change both describe it as an amount change.
 */
function reasonForEdit(
  before: VaultAutoFundSchedule,
  after: { amountKobo: number; frequency: string; executionDay: number | null; executionHour: number; executionMinute: number; endDate: Date | null },
): ConfigChangeReason {
  if (before.amountKobo !== after.amountKobo) return "amount_changed";
  if (
    before.frequency !== after.frequency ||
    (before.executionDay ?? null) !== after.executionDay
  ) {
    return "cadence_changed";
  }
  if (
    before.executionHour !== after.executionHour ||
    before.executionMinute !== after.executionMinute
  ) {
    return "schedule_changed";
  }
  if ((before.endDate?.getTime() ?? null) !== (after.endDate?.getTime() ?? null)) {
    return "end_date_changed";
  }
  return "schedule_changed";
}

export interface CreateAutoFundInput {
  userId: string;
  vaultId: number;
  walletId: number;
  amountKobo: number;
  cadence: CadenceInput;
  startDate?: Date | null;
  endDate?: Date | null;
  changedBy: ConfigActor;
  now?: Date;
}

/**
 * Create a schedule and its first history version.
 * No balance is read and no ledger row is written; the worker debits later.
 */
export async function createAutoFundSchedule(
  input: CreateAutoFundInput,
): Promise<VaultAutoFundSchedule> {
  const now = input.now ?? new Date();

  if (!Number.isFinite(input.amountKobo) || input.amountKobo <= 0) {
    throw new AutoFundConfigError("Enter an amount greater than zero.");
  }

  const cadence = validateCadence(input.cadence);
  if (!cadence.ok) throw new AutoFundConfigError(cadence.message);

  const startDate = input.startDate ?? now;
  if (Number.isNaN(startDate.getTime())) {
    throw new AutoFundConfigError("Start date is not a valid date.");
  }
  const endDate = input.endDate ?? null;
  if (endDate && Number.isNaN(endDate.getTime())) {
    throw new AutoFundConfigError("End date is not a valid date.");
  }
  if (endDate && endDate.getTime() <= startDate.getTime()) {
    throw new AutoFundConfigError("The end date must be after the start date.");
  }

  return db.transaction(async (tx) => {
    const [vault] = await tx
      .select()
      .from(vaultSavings)
      .where(
        and(
          eq(vaultSavings.id, input.vaultId),
          eq(vaultSavings.userId, input.userId),
          eq(vaultSavings.isBroken, false),
        ),
      );
    if (!vault) throw new AutoFundConfigError("Vault not found or already closed", 404);
    if (vault.isCompleted) {
      throw new AutoFundConfigError(
        "This vault has reached its target. Raise the target to keep funding it.",
      );
    }
    if (!vaultAcceptsNewAutoFund(vault)) {
      throw new AutoFundConfigError(FLEXIBLE_VAULT_AUTOFUND_MESSAGE, 409);
    }

    const anchor = startDate.getTime() > now.getTime() ? startDate : now;
    const nextRunAt = firstOccurrenceAtOrAfter(cadence.cadence, anchor);

    const [row] = await tx
      .insert(vaultAutoFundSchedules)
      .values({
        vaultId: input.vaultId,
        userId: input.userId,
        walletId: input.walletId,
        amountKobo: input.amountKobo,
        frequency: cadence.cadence.frequency,
        executionDay: cadence.cadence.executionDay ?? null,
        executionHour: cadence.cadence.executionHour,
        executionMinute: cadence.cadence.executionMinute,
        startDate,
        endDate,
        status: AUTOFUND_ACTIVE,
        nextRunAt,
      })
      .returning();

    if (!row) throw new AutoFundConfigError("Could not set up automatic funding", 500);

    await writeConfigVersion(tx, {
      schedule: row,
      changeReason: "created",
      changedBy: input.changedBy,
      at: now,
    });

    return row;
  });
}

export interface UpdateAutoFundInput {
  userId: string;
  scheduleId: number;
  amountKobo?: number | null;
  frequency?: string;
  executionDay?: number | null;
  executionHour?: number | null;
  executionMinute?: number | null;
  endDate?: Date | null | undefined;
  changedBy: ConfigActor;
  now?: Date;
}

/**
 * Edit a schedule, preserving the configuration it replaces.
 * Locked with `FOR UPDATE` so concurrent edits cannot interleave the version history.
 */
export async function updateAutoFundSchedule(
  input: UpdateAutoFundInput,
): Promise<VaultAutoFundSchedule> {
  const now = input.now ?? new Date();

  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(vaultAutoFundSchedules)
      .where(
        and(
          eq(vaultAutoFundSchedules.id, input.scheduleId),
          eq(vaultAutoFundSchedules.userId, input.userId),
        ),
      )
      .for("update");

    if (!existing) throw new AutoFundConfigError("Funding schedule not found", 404);
    if (existing.status === AUTOFUND_CANCELLED) {
      throw new AutoFundConfigError("This schedule has been cancelled. Set up a new one instead.");
    }

    const amountKobo =
      input.amountKobo === undefined || input.amountKobo === null
        ? existing.amountKobo
        : input.amountKobo;
    if (!Number.isFinite(amountKobo) || amountKobo <= 0) {
      throw new AutoFundConfigError("Enter an amount greater than zero.");
    }

    const cadence = validateCadence({
      frequency: input.frequency ?? existing.frequency,
      executionDay: input.executionDay === undefined ? existing.executionDay : input.executionDay,
      executionHour:
        input.executionHour === undefined ? existing.executionHour : input.executionHour,
      executionMinute:
        input.executionMinute === undefined ? existing.executionMinute : input.executionMinute,
    });
    if (!cadence.ok) throw new AutoFundConfigError(cadence.message);

    let endDate = existing.endDate;
    if (input.endDate !== undefined) {
      endDate = input.endDate;
      if (endDate && Number.isNaN(endDate.getTime())) {
        throw new AutoFundConfigError("End date is not a valid date.");
      }
    }

    const nextRunAt = firstOccurrenceAtOrAfter(cadence.cadence, now);

    const [row] = await tx
      .update(vaultAutoFundSchedules)
      .set({
        amountKobo,
        frequency: cadence.cadence.frequency,
        executionDay: cadence.cadence.executionDay ?? null,
        executionHour: cadence.cadence.executionHour,
        executionMinute: cadence.cadence.executionMinute,
        endDate,
        nextRunAt,
        updatedAt: now,
      })
      .where(eq(vaultAutoFundSchedules.id, input.scheduleId))
      .returning();

    if (!row) throw new AutoFundConfigError("Could not update the funding schedule", 500);

    await writeConfigVersion(tx, {
      schedule: row,
      changeReason: reasonForEdit(existing, {
        amountKobo,
        frequency: cadence.cadence.frequency,
        executionDay: cadence.cadence.executionDay ?? null,
        executionHour: cadence.cadence.executionHour,
        executionMinute: cadence.cadence.executionMinute,
        endDate: endDate ?? null,
      }),
      changedBy: input.changedBy,
      at: now,
    });

    return row;
  });
}

/**
 * Pause, resume or cancel, each written as a version.
 * `change_reason` is recorded explicitly because a status change alters no other field.
 */
export async function setAutoFundStatus(input: {
  userId: string;
  scheduleId: number;
  action: "pause" | "resume" | "cancel";
  cancelledReason?: string | null;
  changedBy: ConfigActor;
  now?: Date;
}): Promise<VaultAutoFundSchedule> {
  const now = input.now ?? new Date();

  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(vaultAutoFundSchedules)
      .where(
        and(
          eq(vaultAutoFundSchedules.id, input.scheduleId),
          eq(vaultAutoFundSchedules.userId, input.userId),
        ),
      )
      .for("update");

    if (!existing) throw new AutoFundConfigError("Funding schedule not found", 404);
    if (existing.status === AUTOFUND_CANCELLED) {
      throw new AutoFundConfigError("This schedule has already been cancelled.");
    }

    const status =
      input.action === "pause"
        ? AUTOFUND_PAUSED
        : input.action === "resume"
          ? AUTOFUND_ACTIVE
          : AUTOFUND_CANCELLED;

    if (input.action === "pause" && existing.status === AUTOFUND_PAUSED) {
      throw new AutoFundConfigError("This schedule is already paused.");
    }
    if (input.action === "resume" && existing.status === AUTOFUND_ACTIVE) {
      throw new AutoFundConfigError("This schedule is already running.");
    }

    // Resuming needs the vault to still be open. Checked here so the rule holds for every caller.
    if (input.action === "resume") {
      const [vault] = await tx
        .select({ isBroken: vaultSavings.isBroken, isCompleted: vaultSavings.isCompleted })
        .from(vaultSavings)
        .where(eq(vaultSavings.id, existing.vaultId));
      if (!vault || vault.isBroken) {
        throw new AutoFundConfigError("That vault is closed, so its funding cannot be resumed.");
      }
      if (vault.isCompleted) {
        throw new AutoFundConfigError(
          "That vault has reached its target. Raise the target to keep funding it.",
        );
      }
    }

    // Resuming re-anchors the next run to now, so occurrences missed while paused are not debited.
    const nextRunAt =
      input.action === "resume"
        ? firstOccurrenceAtOrAfter(
            {
              frequency: existing.frequency as "daily" | "weekly" | "monthly",
              executionDay: existing.executionDay,
              executionHour: existing.executionHour,
              executionMinute: existing.executionMinute,
            },
            now,
          )
        : existing.nextRunAt;

    const [row] = await tx
      .update(vaultAutoFundSchedules)
      .set({
        status,
        nextRunAt,
        cancelledReason:
          input.action === "cancel" ? (input.cancelledReason ?? "customer_cancelled") : existing.cancelledReason,
        updatedAt: now,
      })
      .where(eq(vaultAutoFundSchedules.id, input.scheduleId))
      .returning();

    if (!row) throw new AutoFundConfigError("Could not update the funding schedule", 500);

    await writeConfigVersion(tx, {
      schedule: row,
      changeReason:
        input.action === "pause" ? "paused" : input.action === "resume" ? "resumed" : "cancelled",
      changedBy: input.changedBy,
      at: now,
    });

    return row;
  });
}

/**
 * Backfill an opening version for a schedule that predates versioning, written on first touch.
 * Earlier configurations stay unavailable. `effective_from` is the schedule's `created_at`, not now.
 */
export async function ensureOpeningVersion(
  schedule: VaultAutoFundSchedule,
  changedBy: ConfigActor = "system:backfill",
): Promise<void> {
  const [existing] = await db
    .select({ id: vaultAutoFundConfigVersions.id })
    .from(vaultAutoFundConfigVersions)
    .where(eq(vaultAutoFundConfigVersions.scheduleId, schedule.id))
    .limit(1);
  if (existing) return;

  await db.insert(vaultAutoFundConfigVersions).values({
    scheduleId: schedule.id,
    vaultId: schedule.vaultId,
    userId: schedule.userId,
    walletId: schedule.walletId,
    amountKobo: schedule.amountKobo,
    frequency: schedule.frequency,
    executionDay: schedule.executionDay ?? null,
    executionHour: schedule.executionHour,
    executionMinute: schedule.executionMinute,
    startDate: schedule.startDate,
    endDate: schedule.endDate ?? null,
    status: schedule.status,
    effectiveFrom: schedule.createdAt ?? schedule.startDate,
    effectiveTo: null,
    changeReason: "created",
    changedBy,
  });
}

/** Every configuration this user's schedules have had, newest first. */
export async function listConfigHistory(
  userId: string,
  limit = 20,
): Promise<VaultAutoFundConfigVersion[]> {
  return db
    .select()
    .from(vaultAutoFundConfigVersions)
    .where(eq(vaultAutoFundConfigVersions.userId, userId))
    .orderBy(desc(vaultAutoFundConfigVersions.effectiveFrom), desc(vaultAutoFundConfigVersions.id))
    .limit(limit);
}

/**
 * The configuration in force immediately before the current one, or null.
 * Null means not recorded (never edited, or predates versioning) and must be reported as unavailable.
 */
export async function previousConfigFor(
  userId: string,
  scheduleId: number,
): Promise<VaultAutoFundConfigVersion | null> {
  const rows = await db
    .select()
    .from(vaultAutoFundConfigVersions)
    .where(
      and(
        eq(vaultAutoFundConfigVersions.userId, userId),
        eq(vaultAutoFundConfigVersions.scheduleId, scheduleId),
        sql`${vaultAutoFundConfigVersions.effectiveTo} IS NOT NULL`,
      ),
    )
    .orderBy(desc(vaultAutoFundConfigVersions.effectiveTo), desc(vaultAutoFundConfigVersions.id))
    .limit(1);
  return rows[0] ?? null;
}
