import { and, desc, eq, sql } from "drizzle-orm";
import { balanceAdjustmentRequests, users, type BalanceAdjustmentRequest } from "@workspace/db";

import { db } from "../db";
import type { AdjustmentDirection, OverrideKind } from "./balanceAdjustment";

/** Matches the dual-control TTL: an approval granted last month must not still be spendable today. */
export const ADJUSTMENT_TTL_MS = 24 * 60 * 60 * 1000;

export interface CreateAdjustmentInput {
  userId: string;
  walletId: number | null;
  direction: AdjustmentDirection;
  /** Positive magnitude. */
  amount: number;
  reason: string;
  evidence: string;
  sourceTransactionId?: number | null;
  requestedBy: string;
  requestedByEmail?: string | null;
  requestIp?: string | null;
  now?: Date;
}

export async function createAdjustmentRequest(
  input: CreateAdjustmentInput,
): Promise<BalanceAdjustmentRequest> {
  const now = input.now ?? new Date();
  const [row] = await db
    .insert(balanceAdjustmentRequests)
    .values({
      userId: input.userId,
      walletId: input.walletId ?? null,
      direction: input.direction,
      amount: input.amount.toFixed(2),
      reason: input.reason,
      evidence: input.evidence,
      sourceTransactionId: input.sourceTransactionId ?? null,
      requestedBy: input.requestedBy,
      requestedByEmail: input.requestedByEmail ?? null,
      requestIp: input.requestIp ?? null,
      expiresAt: new Date(now.getTime() + ADJUSTMENT_TTL_MS),
    })
    .returning();
  return row!;
}

export async function getAdjustmentRequest(id: number): Promise<BalanceAdjustmentRequest | null> {
  const [row] = await db
    .select()
    .from(balanceAdjustmentRequests)
    .where(eq(balanceAdjustmentRequests.id, id));
  return row ?? null;
}

export async function listAdjustmentRequests(opts: {
  state?: string;
  userId?: string;
  limit?: number;
}): Promise<BalanceAdjustmentRequest[]> {
  const filters = [
    opts.state ? eq(balanceAdjustmentRequests.state, opts.state) : undefined,
    opts.userId ? eq(balanceAdjustmentRequests.userId, opts.userId) : undefined,
  ].filter(Boolean);

  return db
    .select()
    .from(balanceAdjustmentRequests)
    .where(filters.length ? and(...(filters as any[])) : undefined)
    .orderBy(desc(balanceAdjustmentRequests.requestedAt))
    .limit(Math.min(Math.max(opts.limit ?? 50, 1), 200));
}

/** Is this account a test actor / test customer? Drives the rehearsal-only rules. */
export async function isTestAccount(userId: string): Promise<boolean> {
  const [row] = await db
    .select({ isTestActor: users.isTestActor })
    .from(users)
    .where(eq(users.id, userId));
  return !!row?.isTestActor;
}

/**
 * Claim a PENDING request for decision, so two approvers racing cannot both win.
 *
 * The conditional UPDATE is the lock, the same pattern the scheduler and the stuck-transfer escalation
 * use. Returning the row only to the winner means the caller can treat a false as "someone else got
 * there first" rather than having to re-read and guess.
 */
export async function claimPendingRequest(id: number): Promise<BalanceAdjustmentRequest | null> {
  const [row] = await db
    .update(balanceAdjustmentRequests)
    .set({ state: "PENDING" })
    .where(and(eq(balanceAdjustmentRequests.id, id), eq(balanceAdjustmentRequests.state, "PENDING")))
    .returning();
  return row ?? null;
}

export interface RecordExecutionInput {
  id: number;
  decidedBy: string;
  decidedByEmail?: string | null;
  executedTransactionId: number | null;
  simulated: boolean;
  overrides: OverrideKind[];
  now?: Date;
}

/**
 * Mark the request executed, and refuse to do so twice.
 *
 * The `state = 'PENDING'` predicate is what makes this safe to call from a handler that may be retried:
 * the second attempt updates nothing and returns null, rather than stamping a second decision over the
 * first. The money movement itself is guarded independently by `creditWallet`/`debitWallet`, which take
 * a row lock and enforce the cap in the same statement.
 */
export async function recordExecution(
  input: RecordExecutionInput,
): Promise<BalanceAdjustmentRequest | null> {
  const now = input.now ?? new Date();
  const [row] = await db
    .update(balanceAdjustmentRequests)
    .set({
      state: "EXECUTED",
      decidedBy: input.decidedBy,
      decidedByEmail: input.decidedByEmail ?? null,
      decidedAt: now,
      executedTransactionId: input.executedTransactionId,
      executedAt: now,
      simulated: input.simulated,
      overrideUsed: input.overrides.length > 0,
      overrideKinds: input.overrides.length > 0 ? input.overrides.join(",") : null,
    })
    .where(and(eq(balanceAdjustmentRequests.id, input.id), eq(balanceAdjustmentRequests.state, "PENDING")))
    .returning();
  return row ?? null;
}

export async function recordRejection(input: {
  id: number;
  decidedBy: string;
  decidedByEmail?: string | null;
  rejectionReason: string;
  overrides: OverrideKind[];
  now?: Date;
}): Promise<BalanceAdjustmentRequest | null> {
  const now = input.now ?? new Date();
  const [row] = await db
    .update(balanceAdjustmentRequests)
    .set({
      state: "REJECTED",
      decidedBy: input.decidedBy,
      decidedByEmail: input.decidedByEmail ?? null,
      decidedAt: now,
      rejectionReason: input.rejectionReason,
      overrideUsed: input.overrides.length > 0,
      overrideKinds: input.overrides.length > 0 ? input.overrides.join(",") : null,
    })
    .where(and(eq(balanceAdjustmentRequests.id, input.id), eq(balanceAdjustmentRequests.state, "PENDING")))
    .returning();
  return row ?? null;
}

/**
 * Expire stale pending requests.
 *
 * Without this a request sits PENDING for ever and the queue stops being a queue. Expiry is a state
 * change rather than a delete so the fact that somebody asked, and nobody answered, survives.
 */
export async function expireStaleRequests(now: Date = new Date()): Promise<number> {
  const rows = await db
    .update(balanceAdjustmentRequests)
    .set({ state: "EXPIRED" })
    .where(
      and(
        eq(balanceAdjustmentRequests.state, "PENDING"),
        sql`${balanceAdjustmentRequests.expiresAt} <= ${now.toISOString()}::timestamp`,
      ),
    )
    .returning({ id: balanceAdjustmentRequests.id });
  return rows.length;
}
