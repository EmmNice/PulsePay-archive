/*
 * Who did it: the acting staff member, in the form every audit record stores.
 *
 * Since staff sign in to their own accounts (staff_accounts), the request carries `req.staff`. The
 * audit writers were still looking the actor up in the CUSTOMER table by the staff account's id, which
 * finds nothing, so every line in admin_audit_logs was written as `admin_email = "unknown"`,
 * `admin_role = "UNKNOWN"` and no staff ID (prod: 132 of 132 rows in the 14 days to 31 Oct 2026).
 * This reads the identity the console already authenticated.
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
 * Names and staff IDs for audit lines written before they were recorded. The old lines kept the
 * staff account's id in `admin_id` even when everything else said "unknown", so the person can
 * still be named by looking that id up.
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
