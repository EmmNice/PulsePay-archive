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
