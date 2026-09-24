import { and, desc, eq, inArray, isNull, like, sql } from "drizzle-orm";

import { db } from "../db";
import { adminAuditLogs, adminProfiles, users, type AdminProfile } from "@workspace/db";
import {
  ADMIN_STATUSES,
  generateStaffId,
  isAdminDepartment,
  isAdminStatus,
  type AdminDepartment,
  type AdminStatus,
} from "./staffId";

export function roleIdForFlags(user: {
  isSuperAdmin?: boolean | null;
  isFinanceAdmin?: boolean | null;
  isComplianceAdmin?: boolean | null;
  isSupportAdmin?: boolean | null;
  isCardAdmin?: boolean | null;
  isAdmin?: boolean | null;
} | null | undefined): string {
  if (!user) return "UNKNOWN";
  if (user.isSuperAdmin) return "SUPER_ADMIN";
  if (user.isFinanceAdmin) return "FINANCE";
  if (user.isComplianceAdmin) return "COMPLIANCE";
  if (user.isSupportAdmin) return "SUPPORT";
  if (user.isCardAdmin) return "CARD";
  if (user.isAdmin) return "ADMIN";
  return "UNKNOWN";
}

export async function profileForUser(userId: string): Promise<AdminProfile | null> {
  if (!userId) return null;
  const [row] = await db.select().from(adminProfiles).where(eq(adminProfiles.userId, userId));
  return row ?? null;
}

export async function profileForStaffId(staffId: string): Promise<AdminProfile | null> {
  if (!staffId) return null;
  const [row] = await db.select().from(adminProfiles).where(eq(adminProfiles.staffId, staffId));
  return row ?? null;
}

export async function staffIdsForUsers(userIds: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(userIds.filter((id): id is string => !!id))];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({ userId: adminProfiles.userId, staffId: adminProfiles.staffId })
    .from(adminProfiles)
    .where(inArray(adminProfiles.userId, unique));
  return new Map(rows.map((r) => [r.userId, r.staffId]));
}

const ALLOCATION_ATTEMPTS = 8;

async function issuedStaffIds(): Promise<string[]> {
  const fromProfiles = await db
    .select({ staffId: adminProfiles.staffId, previous: adminProfiles.previousStaffIds })
    .from(adminProfiles);

  const fromAudit = await db
    .selectDistinct({ staffId: adminAuditLogs.adminStaffId })
    .from(adminAuditLogs)
    .catch((err: any) => {
      console.error(`[AdminProfiles] could not read issued ids from the audit trail: ${err?.message}`);
      return [] as { staffId: string | null }[];
    });

  return [
    ...fromProfiles.map((r) => r.staffId),
    ...fromProfiles.flatMap((r) => (Array.isArray(r.previous) ? r.previous.map(String) : [])),
    ...fromAudit.map((r) => r.staffId).filter((s): s is string => !!s),
  ].filter((s): s is string => !!s);
}

function isUniqueViolation(err: unknown): boolean {
  for (let cur: any = err, depth = 0; cur && depth < 5; cur = cur.cause, depth += 1) {
    if (String(cur.code) === "23505") return true;
    if (typeof cur.constraint === "string" && cur.constraint.includes("admin_profiles")) return true;
  }
  return /duplicate key|unique constraint|23505/i.test(
    String((err as any)?.message ?? "") + " " + String((err as any)?.cause?.message ?? ""),
  );
}

export interface IssueProfileInput {
  userId: string;
  fullName: string;
  corporateEmail: string;
  department: AdminDepartment;
  roleId: string;
  createdByStaffId?: string | null;
  now?: Date;
}

export async function issueAdminProfile(input: IssueProfileInput): Promise<AdminProfile> {
  const existing = await profileForUser(input.userId);
  if (existing) return existing;

  if (!isAdminDepartment(input.department)) {
    throw new Error(`Not a known department: ${input.department}`);
  }

  let lastError: unknown = null;
  for (let attempt = 0; attempt < ALLOCATION_ATTEMPTS; attempt += 1) {
    const candidate = generateStaffId(await issuedStaffIds());

    try {
      const [created] = await db
        .insert(adminProfiles)
        .values({
          staffId: candidate,
          userId: input.userId,
          fullName: input.fullName,
          corporateEmail: input.corporateEmail,
          department: input.department,
          status: "ACTIVE",
          roleId: input.roleId,
          createdByStaffId: input.createdByStaffId ?? null,
        })
        .returning();
      if (created) return created;
    } catch (err: any) {
      lastError = err;
      const raced = await profileForUser(input.userId);
      if (raced) return raced;
      if (isUniqueViolation(err)) continue;
      throw err;
    }
  }

  throw new Error(
    `Could not allocate a staff ID after ${ALLOCATION_ATTEMPTS} attempts: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}

export async function ensureAdminProfile(user: {
  id: string;
  email?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  isAdmin?: boolean | null;
  isSuperAdmin?: boolean | null;
  isFinanceAdmin?: boolean | null;
  isComplianceAdmin?: boolean | null;
  isSupportAdmin?: boolean | null;
  isCardAdmin?: boolean | null;
}): Promise<AdminProfile | null> {
  if (!user?.id) return null;
  if (!user.isAdmin && !user.isSuperAdmin) return null;

  const existing = await profileForUser(user.id);
  if (existing) return existing;

  const parts = [user.firstName, user.lastName].map((p) => String(p ?? "").trim()).filter(Boolean);
  const derivedName = parts.length
    ? parts.join(" ")
    : String(user.email ?? "").split("@")[0] || "Unnamed admin";

  return issueAdminProfile({
    userId: user.id,
    fullName: derivedName.slice(0, 120),
    corporateEmail: String(user.email ?? "").trim() || `${user.id}@unknown`,
    department: "UNASSIGNED",
    roleId: roleIdForFlags(user),
  });
}

export async function refreshProfileRole(userId: string, roleId: string): Promise<void> {
  await db
    .update(adminProfiles)
    .set({ roleId, updatedAt: new Date() })
    .where(eq(adminProfiles.userId, userId));
}

export async function setAdminStatus(userId: string, status: AdminStatus): Promise<void> {
  if (!isAdminStatus(status)) throw new Error(`Not a known admin status: ${status}`);
  await db
    .update(adminProfiles)
    .set({ status, updatedAt: new Date() })
    .where(eq(adminProfiles.userId, userId));
}

export async function lockStaffNameOnFirstSignIn(userId: string): Promise<void> {
  try {
    await db
      .update(adminProfiles)
      .set({ nameLockedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(adminProfiles.userId, userId), isNull(adminProfiles.nameLockedAt)));
  } catch (err) {
    console.error(
      `[AdminProfile] could not lock the staff name for ${userId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function updateAdminProfile(
  userId: string,
  patch: { fullName?: string; department?: AdminDepartment; corporateEmail?: string },
): Promise<void> {
  const set: Record<string, unknown> = { updatedAt: new Date() };
  if (patch.fullName !== undefined) set.fullName = patch.fullName;
  if (patch.department !== undefined) set.department = patch.department;
  if (patch.corporateEmail !== undefined) set.corporateEmail = patch.corporateEmail;
  if (Object.keys(set).length === 1) return;
  await db.update(adminProfiles).set(set).where(eq(adminProfiles.userId, userId));
}

export async function listAdminProfiles(): Promise<
  (AdminProfile & { isAdminNow: boolean; loginEmail: string | null })[]
> {
  const rows = await db
    .select({
      profile: adminProfiles,
      isAdmin: users.isAdmin,
      isSuperAdmin: users.isSuperAdmin,
      loginEmail: users.email,
    })
    .from(adminProfiles)
    .leftJoin(users, eq(users.id, adminProfiles.userId))
    .orderBy(adminProfiles.staffId);

  return rows.map((r) => ({
    ...r.profile,
    isAdminNow: !!(r.isAdmin || r.isSuperAdmin),
    loginEmail: r.loginEmail ?? null,
  }));
}

export async function incompleteProfileCount(): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(adminProfiles)
    .where(and(eq(adminProfiles.department, "UNASSIGNED"), eq(adminProfiles.status, "ACTIVE")));
  return Number(row?.n ?? 0);
}

export { ADMIN_STATUSES };
