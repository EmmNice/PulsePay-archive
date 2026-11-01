/*
 * The acting staff member, in the form every audit record stores. Staff sign in to staff_accounts,
 * so the identity comes from `req.staff`. Looking the id up in the customer table finds nothing and
 * writes "unknown" into admin_audit_logs.
 */

import type { Request } from "express";

export interface StaffActor {
  /** staff_accounts.id */
  id: string;
  /** "PP2058" */
  staffId: string | null;
  /** "Emmy Nice" */
  name: string | null;
  email: string;
  /** "SUPER_ADMIN" | "FINANCE" | ... (the first role, upper-cased, for the role column) */
  role: string;
  department: string | null;
}

export function staffActorOf(req: Request): StaffActor | null {
  const staff = (req as any).staff as
    | { id: string; staffId: string; fullName: string; email: string; roles: string[]; department: string }
    | undefined;
  if (!staff) return null;
  const roles = Array.isArray(staff.roles) ? staff.roles : [];
  return {
    id: staff.id,
    staffId: staff.staffId || null,
    name: staff.fullName?.trim() || null,
    email: staff.email,
    role: (roles[0] ?? "staff").toUpperCase(),
    department: staff.department || null,
  };
}

/** "Emmy Nice (PP2058)", for log lines and messages. */
export function staffLabel(actor: Pick<StaffActor, "name" | "staffId" | "email"> | null | undefined): string {
  if (!actor) return "unknown staff";
  const who = actor.name || actor.email;
  return actor.staffId ? `${who} (${actor.staffId})` : who;
}

/**
 * Names and staff IDs for older audit lines that recorded only the staff account's id in
 * `admin_id`, so the person can still be named.
 */
export async function staffDirectoryFor(ids: readonly string[]): Promise<Map<string, { staffId: string; name: string }>> {
  const unique = [...new Set(ids.filter((v) => /^[0-9a-f-]{36}$/i.test(String(v))))];
  const out = new Map<string, { staffId: string; name: string }>();
  if (!unique.length) return out;
  const { db } = await import("../db.js");
  const { staffAccounts } = await import("@workspace/db/schema");
  const { inArray } = await import("drizzle-orm");
  const rows = await db
    .select({ id: staffAccounts.id, staffId: staffAccounts.staffId, fullName: staffAccounts.fullName })
    .from(staffAccounts)
    .where(inArray(staffAccounts.id, unique));
  for (const r of rows) out.set(String(r.id), { staffId: r.staffId, name: r.fullName });
  return out;
}
