/**
 * The staff audit trail writer.
 *
 * Every consequential staff action — a sign-in, an invite, a suspension, a role change — lands one
 * row in `staff_audit_logs`, named by the actor's `PP0234` staff id. It is keyed on the staff
 * identity, never a `users.id`, so the trail resolves to an officer without a detour through the
 * customer table.
 *
 * Writes are best-effort and never throw into the caller: an audit failure must not block a sign-in
 * or a legitimate administrative action. A failure is logged loudly instead, because a silent audit
 * gap is its own incident.
 */
import { staffAuditLogs } from "@workspace/db";

import { db } from "../db";

export interface StaffAuditEntry {
  actorStaffId?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  metadata?: Record<string, unknown> | null;
  ipAddress?: string | null;
}

export async function recordStaffAudit(entry: StaffAuditEntry): Promise<void> {
  try {
    await db.insert(staffAuditLogs).values({
      actorStaffId: entry.actorStaffId ?? null,
      action: entry.action,
      targetType: entry.targetType ?? null,
      targetId: entry.targetId ?? null,
      metadata: (entry.metadata ?? null) as any,
      ipAddress: entry.ipAddress ?? null,
    });
  } catch (err: any) {
    console.error(`[StaffAudit] could not write "${entry.action}": ${err?.message}`);
  }
}
