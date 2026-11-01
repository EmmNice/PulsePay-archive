/**
 * Store for staff-raised suspicious-activity flags and their Compliance/Risk review lifecycle.
 *
 * Status moves PENDING -> UNDER_REVIEW -> APPROVED | REJECTED. Every transition is a conditional
 * UPDATE guarded on the expected current status, so two reviewers cannot both claim or both decide
 * the same flag, and it also writes an append-only activity_flag_events row. A decision only records
 * the outcome; restricting the customer is a separate accounts.restrict action under dual control.
 */
import { sql } from "drizzle-orm";
import { randomBytes } from "crypto";
import { db } from "../db";

export const FLAG_SUBJECT_TYPES = ["CUSTOMER", "TRANSACTION", "ACTIVITY"] as const;
export const FLAG_QUEUES = ["COMPLIANCE", "RISK"] as const;
export const FLAG_CATEGORIES = [
  "SUSPECTED_FRAUD",
  "AML",
  "ACCOUNT_TAKEOVER",
  "ABUSE",
  "OTHER",
] as const;
export const FLAG_DECISIONS = ["APPROVED", "REJECTED"] as const;

export type FlagSubjectType = (typeof FLAG_SUBJECT_TYPES)[number];
export type FlagQueue = (typeof FLAG_QUEUES)[number];
export type FlagCategory = (typeof FLAG_CATEGORIES)[number];
export type FlagDecision = (typeof FLAG_DECISIONS)[number];

export interface ActivityFlag {
  id: number;
  reference: string;
  subjectType: string;
  subjectId: string;
  category: string;
  reason: string;
  queue: string;
  status: string;
  raisedByStaffId: string;
  raisedByName: string | null;
  assignedToStaffId: string | null;
  assignedToName: string | null;
  reviewedByStaffId: string | null;
  reviewedByName: string | null;
  outcome: string | null;
  reviewNote: string | null;
  createdAt: string | Date;
  updatedAt: string | Date;
}

type Executor = Pick<typeof db, "execute">;

function rows(result: any): any[] {
  if (!result) return [];
  if (Array.isArray(result)) return result;
  if (Array.isArray(result.rows)) return result.rows;
  return [];
}

function mapRow(r: any): ActivityFlag {
  return {
    id: Number(r.id),
    reference: r.reference,
    subjectType: r.subject_type,
    subjectId: r.subject_id,
    category: r.category,
    reason: r.reason,
    queue: r.queue,
    status: r.status,
    raisedByStaffId: r.raised_by_staff_id,
    raisedByName: r.raised_by_name ?? null,
    assignedToStaffId: r.assigned_to_staff_id ?? null,
    assignedToName: r.assigned_to_name ?? null,
    reviewedByStaffId: r.reviewed_by_staff_id ?? null,
    reviewedByName: r.reviewed_by_name ?? null,
    outcome: r.outcome ?? null,
    reviewNote: r.review_note ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function generateFlagReference(): string {
  return `FLG-${Date.now().toString(36).toUpperCase()}-${randomBytes(3).toString("hex").toUpperCase()}`;
}

async function recordEvent(
  exec: Executor,
  flagId: number,
  from: string | null,
  to: string,
  actorStaffId: string,
  actorName: string | null,
  note: string | null,
): Promise<void> {
  await exec.execute(sql`
    INSERT INTO activity_flag_events (flag_id, from_status, to_status, actor_staff_id, actor_name, note)
    VALUES (${flagId}, ${from}, ${to}, ${actorStaffId}, ${actorName}, ${note})
  `);
}

export interface CreateFlagInput {
  subjectType: FlagSubjectType;
  subjectId: string;
  category: FlagCategory;
  reason: string;
  queue: FlagQueue;
  actorStaffId: string;
  actorName?: string | null;
}

export async function createFlag(input: CreateFlagInput, exec: Executor = db): Promise<ActivityFlag> {
  const reference = generateFlagReference();
  const result = await exec.execute(sql`
    INSERT INTO activity_flags
      (reference, subject_type, subject_id, category, reason, queue, status, raised_by_staff_id, raised_by_name)
    VALUES
      (${reference}, ${input.subjectType}, ${input.subjectId}, ${input.category}, ${input.reason},
       ${input.queue}, 'PENDING', ${input.actorStaffId}, ${input.actorName ?? null})
    RETURNING *
  `);
  const flag = mapRow(rows(result)[0]);
  await recordEvent(exec, flag.id, null, "PENDING", input.actorStaffId, input.actorName ?? null, input.reason);
  return flag;
}

export interface ListFlagsFilter {
  status?: string;
  queue?: string;
  raisedByStaffId?: string;
  limit?: number;
}

export async function listFlags(filter: ListFlagsFilter = {}, exec: Executor = db): Promise<ActivityFlag[]> {
  const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
  const conds = [sql`TRUE`];
  if (filter.status) conds.push(sql`status = ${filter.status}`);
  if (filter.queue) conds.push(sql`queue = ${filter.queue}`);
  if (filter.raisedByStaffId) conds.push(sql`raised_by_staff_id = ${filter.raisedByStaffId}`);
  const where = conds.reduce((acc, c, i) => (i === 0 ? c : sql`${acc} AND ${c}`));
  const result = await exec.execute(sql`
    SELECT * FROM activity_flags WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ${limit}
  `);
  return rows(result).map(mapRow);
}

export async function getFlag(id: number, exec: Executor = db): Promise<ActivityFlag | null> {
  const result = await exec.execute(sql`SELECT * FROM activity_flags WHERE id = ${id}`);
  const r = rows(result)[0];
  return r ? mapRow(r) : null;
}

export type TransitionResult =
  | { ok: true; flag: ActivityFlag }
  | { ok: false; reason: "not_found" | "invalid_state"; status?: string };

export async function claimFlag(
  args: { id: number; actorStaffId: string; actorName?: string | null },
  exec: Executor = db,
): Promise<TransitionResult> {
  const result = await exec.execute(sql`
    UPDATE activity_flags
       SET status = 'UNDER_REVIEW',
           assigned_to_staff_id = ${args.actorStaffId},
           assigned_to_name = ${args.actorName ?? null},
           updated_at = now()
     WHERE id = ${args.id} AND status = 'PENDING'
     RETURNING *
  `);
  const r = rows(result)[0];
  if (!r) return failure(args.id, exec);
  await recordEvent(exec, args.id, "PENDING", "UNDER_REVIEW", args.actorStaffId, args.actorName ?? null, null);
  return { ok: true, flag: mapRow(r) };
}

export async function decideFlag(
  args: {
    id: number;
    decision: FlagDecision;
    note: string;
    actorStaffId: string;
    actorName?: string | null;
  },
  exec: Executor = db,
): Promise<TransitionResult> {
  const result = await exec.execute(sql`
    UPDATE activity_flags
       SET status = ${args.decision},
           outcome = ${args.decision},
           reviewed_by_staff_id = ${args.actorStaffId},
           reviewed_by_name = ${args.actorName ?? null},
           review_note = ${args.note},
           updated_at = now()
     WHERE id = ${args.id} AND status = 'UNDER_REVIEW'
     RETURNING *
  `);
  const r = rows(result)[0];
  if (!r) return failure(args.id, exec);
  await recordEvent(exec, args.id, "UNDER_REVIEW", args.decision, args.actorStaffId, args.actorName ?? null, args.note);
  return { ok: true, flag: mapRow(r) };
}

async function failure(id: number, exec: Executor): Promise<TransitionResult> {
  const current = await getFlag(id, exec);
  if (!current) return { ok: false, reason: "not_found" };
  return { ok: false, reason: "invalid_state", status: current.status };
}
