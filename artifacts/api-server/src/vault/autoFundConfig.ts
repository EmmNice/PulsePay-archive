// Auto Fund configuration: created, edited and stopped WITHOUT destroying what it was before.
//
// The edit path used to be `UPDATE vault_auto_fund_schedules SET amount_kobo = ..., frequency = ...`
// inline in the route. The moment a customer moved ₦5,000 every Friday to ₦10,000 every Monday, the
// Friday arrangement ceased to exist anywhere, and "what was my Auto Fund before?" could only be
// answered by reading a cadence out of past occurrence rows. That is an inference about somebody's
// money, and it is wrong in two ways that matter: occurrences cannot tell a changed setting from one
// that simply did not fire, and a schedule edited before its first run has no occurrences at all.
//
// So every change writes a version row in THE SAME TRANSACTION as the change itself. There is no
// window in which the schedule and its history disagree, because a crash between them is impossible.
//
// ## Why this module exists at all
//
// The create and update logic was inline in two route handlers, which is why it had no history:
// there was nowhere to put the second write that both paths would share. Fin needs the same
// behaviour as the Vault screen — identical validation, identical history, identical constraints —
// and the only honest way to give it that is one service both call. A parallel implementation for
// Fin would drift, and the first thing to drift would be a validation rule.
//
// ## This module moves no money
//
// It writes `vault_auto_fund_schedules` and `vault_auto_fund_config_versions`. It does not read or
// write a wallet balance, does not write a ledger row, and does not call the execution engine in
// `autoFund.ts`. The debit happens later, in a cron-driven worker claiming on `next_run_at`, through
// the settlement path this module has no reference to. See fin/actionSafety.ts for why that
// separation is enforced by test and not merely by convention.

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

/** Any drizzle executor — the live `db` or a transaction handle. */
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
 * Who made the change. `customer:fin` is deliberately distinct from `customer`.
 *
 * If a customer ever disputes a schedule, the first question is where it came from. An audit trail
 * that cannot separate "they set this on the Vault screen" from "they confirmed this inside Fin"
 * cannot answer that, so the distinction is recorded at the point of change rather than inferred
 * later from timestamps.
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

/**
 * Close the open version and write the new one.
 *
 * Both halves in one call because they are one fact: a configuration stopped being true at the
 * instant another started. Splitting them would allow two open versions, and "the current version"
 * would stop being a lookup.
 */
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
 * Name what actually changed, for the history row.
 *
 * Amount is checked before cadence because a customer who changes both almost always describes it
 * as "I increased it", and the reason is what gets read back to them.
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
 *
 * Writes only the schedule and the version. No balance is read and no ledger row is written — the
 * mandate authorises the worker to debit later; creating it debits nothing.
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
 * Edit a schedule, preserving the configuration it is replacing.
 *
 * Row-locked with `FOR UPDATE` so two concurrent edits cannot interleave into a history where one
 * version's `effective_from` precedes the row it supposedly replaced.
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
 * Pause, resume or cancel — each a version in its own right.
 *
 * A status change alters no field that a diff would reveal, which is why `change_reason` is
 * recorded explicitly rather than computed. Without it, a pause and a resume are indistinguishable
 * in the history.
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

    // Resuming needs the vault to still be open. Checked here rather than at the call site so the
    // rule holds for every caller, including Fin, rather than only for the route that had it.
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

    // Resuming re-anchors the next run to now: the dates it would have fired while paused have
    // passed, and reviving them would debit for occurrences the customer deliberately stopped.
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
 * Backfill a version for a schedule that predates this table.
 *
 * Schedules created before versioning existed have no history, and the honest thing is for Fin to
 * say the earlier configuration is unavailable rather than to invent one. But their CURRENT
 * configuration is known, so an opening version is written the first time one is touched — which
 * makes every change from now on answerable even for an old schedule.
 *
 * `effective_from` is the schedule's own `created_at`, not now: claiming the current settings began
 * at the moment of backfill would be a false statement about when they took effect.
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
 *
 * Null genuinely means "not recorded" — either the schedule has never been edited, or it predates
 * versioning. Both cases must be reported as unavailable rather than filled in from occurrences.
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
