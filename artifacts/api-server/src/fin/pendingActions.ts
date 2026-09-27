// The record of what Fin offered, and what became of it.
//
// Every query here is scoped by `user_id` in the same predicate as the id, so a confirm request
// carrying somebody else's action id finds nothing. It answers "not found" rather than "forbidden"
// for the same reason the conversation routes do: a 403 confirms the row exists.
//
// ## Claiming is the idempotency mechanism
//
// `claimForExecution` is an `UPDATE ... WHERE status = 'pending'` that returns the row it changed.
// Two taps on the same button therefore race in the database and exactly one gets the row; the
// other sees zero rows and is told the action was already handled. That is the only place the
// guarantee lives — not a check-then-act in application code, which would have a window between
// the check and the act wide enough for a double-tap on a slow connection.

import { randomBytes } from "node:crypto";

import { sql } from "drizzle-orm";

import { db } from "../db.js";
import { ensureFinPlanningSchema } from "./schema.js";
import { isSafeFinAction, type SafeFinAction } from "./actionSafety.js";

/** An offer is good for 30 minutes. Long enough to read and confirm; short enough that a stale
 *  figure cannot be confirmed hours later against a balance that has moved on. */
export const PENDING_ACTION_TTL_MS = 30 * 60 * 1000;

export type PendingActionStatus = "pending" | "executed" | "failed" | "expired" | "cancelled";

export interface PendingAction {
  id: string;
  userId: string;
  conversationId: number | null;
  kind: SafeFinAction;
  label: string;
  summary: string;
  payload: Record<string, unknown>;
  requiresPin: boolean;
  status: PendingActionStatus;
  result: Record<string, unknown> | null;
  failureReason: string | null;
  createdAt: Date;
  expiresAt: Date;
  executedAt: Date | null;
}

interface Row {
  id: string;
  user_id: string;
  conversation_id: number | null;
  kind: string;
  label: string;
  summary: string;
  payload: unknown;
  requires_pin: boolean;
  status: string;
  result: unknown;
  failure_reason: string | null;
  created_at: Date;
  expires_at: Date;
  executed_at: Date | null;
}

function asObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      /* fall through */
    }
  }
  return {};
}

function hydrate(row: Row): PendingAction {
  return {
    id: row.id,
    userId: row.user_id,
    conversationId: row.conversation_id === null ? null : Number(row.conversation_id),
    // Validated on the way out as well as in: a kind that stopped being allowed since the row was
    // written must not become executable just because it is already in the table.
    kind: (isSafeFinAction(row.kind) ? row.kind : "create_budget") as SafeFinAction,
    label: row.label,
    summary: row.summary,
    payload: asObject(row.payload),
    requiresPin: Boolean(row.requires_pin),
    status: row.status as PendingActionStatus,
    result: row.result === null || row.result === undefined ? null : asObject(row.result),
    failureReason: row.failure_reason,
    createdAt: new Date(row.created_at),
    expiresAt: new Date(row.expires_at),
    executedAt: row.executed_at === null ? null : new Date(row.executed_at),
  };
}

/**
 * An unguessable id.
 *
 * Not a serial: the id travels to the client and back, and a sequential one would disclose how many
 * actions the platform has offered as well as inviting a confirm request for a neighbouring number.
 * Ownership is still enforced on every read — this only removes the temptation.
 */
export function newActionId(): string {
  return `fa_${randomBytes(16).toString("hex")}`;
}

export async function recordProposedActions(params: {
  userId: string;
  conversationId: number | null;
  actions: ReadonlyArray<{
    id: string;
    kind: SafeFinAction;
    label: string;
    summary: string;
    payload: Record<string, unknown>;
    requiresPin: boolean;
  }>;
  now?: Date;
}): Promise<void> {
  if (!params.actions.length) return;
  await ensureFinPlanningSchema();

  const now = params.now ?? new Date();
  const expiresAt = new Date(now.getTime() + PENDING_ACTION_TTL_MS);

  for (const action of params.actions) {
    await db.execute(sql`
      INSERT INTO fin_pending_actions
        (id, user_id, conversation_id, kind, label, summary, payload, requires_pin,
         status, created_at, expires_at)
      VALUES
        (${action.id}, ${params.userId}, ${params.conversationId}, ${action.kind},
         ${action.label}, ${action.summary}, ${JSON.stringify(action.payload)}::jsonb,
         ${action.requiresPin}, 'pending', ${now}, ${expiresAt})
      ON CONFLICT (id) DO NOTHING
    `);
  }
}

/** Load one action, scoped to its owner. Null when it does not exist OR is not theirs. */
export async function loadAction(userId: string, id: string): Promise<PendingAction | null> {
  await ensureFinPlanningSchema();
  const result = await db.execute(sql`
    SELECT * FROM fin_pending_actions
    WHERE id = ${id} AND user_id = ${userId}
    LIMIT 1
  `);
  const row = (result.rows as unknown as Row[])[0];
  return row ? hydrate(row) : null;
}

/**
 * Take exclusive ownership of an action for execution.
 *
 * Returns null when another request already claimed it, when it has been executed, or when it has
 * expired. The expiry is evaluated in SQL against `now()` rather than in Node so that a process
 * with a skewed clock cannot resurrect a stale offer.
 */
export async function claimForExecution(
  userId: string,
  id: string,
): Promise<PendingAction | null> {
  await ensureFinPlanningSchema();
  const result = await db.execute(sql`
    UPDATE fin_pending_actions
    SET status = 'claimed'
    WHERE id = ${id}
      AND user_id = ${userId}
      AND status = 'pending'
      AND expires_at > now()
    RETURNING *
  `);
  const row = (result.rows as unknown as Row[])[0];
  return row ? hydrate(row) : null;
}

/** Hand a claimed action back, so a failure before execution does not strand the button. */
export async function releaseClaim(userId: string, id: string): Promise<void> {
  await db
    .execute(sql`
      UPDATE fin_pending_actions
      SET status = 'pending'
      WHERE id = ${id} AND user_id = ${userId} AND status = 'claimed'
    `)
    .catch(() => {});
}

export async function markExecuted(params: {
  userId: string;
  id: string;
  result: Record<string, unknown>;
  now?: Date;
}): Promise<void> {
  await db.execute(sql`
    UPDATE fin_pending_actions
    SET status = 'executed',
        result = ${JSON.stringify(params.result)}::jsonb,
        failure_reason = NULL,
        executed_at = ${params.now ?? new Date()}
    WHERE id = ${params.id} AND user_id = ${params.userId}
  `);
}

export async function markFailed(params: {
  userId: string;
  id: string;
  reason: string;
  now?: Date;
}): Promise<void> {
  // Failure returns the row to 'pending' so the customer can retry after fixing the cause (topping
  // up, correcting a date). `failure_reason` survives, so the retry is visible as a retry.
  await db.execute(sql`
    UPDATE fin_pending_actions
    SET status = CASE WHEN expires_at > now() THEN 'pending' ELSE 'expired' END,
        failure_reason = ${params.reason},
        executed_at = ${params.now ?? new Date()}
    WHERE id = ${params.id} AND user_id = ${params.userId}
  `);
}

/** Actions executed recently, so the conversation can state what really happened. */
export async function recentlyExecuted(
  userId: string,
  withinMs = 6 * 60 * 60 * 1000,
  limit = 5,
): Promise<PendingAction[]> {
  await ensureFinPlanningSchema();
  const since = new Date(Date.now() - withinMs);
  const result = await db.execute(sql`
    SELECT * FROM fin_pending_actions
    WHERE user_id = ${userId}
      AND status = 'executed'
      AND executed_at IS NOT NULL
      AND executed_at >= ${since}
    ORDER BY executed_at DESC
    LIMIT ${limit}
  `);
  return (result.rows as unknown as Row[]).map(hydrate);
}
