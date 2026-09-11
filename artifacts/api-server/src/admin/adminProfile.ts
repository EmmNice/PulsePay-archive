/**
 * Reading and issuing admin staffing records.
 * ─────────────────────────────────────────────────────────────────────────────
 * The impure half of the staff-ID feature. `staffId.ts` decides what an id looks like and what the
 * required fields are; this decides who has one, and hands out the next.
 *
 * ## Allocation is a race, and the unique index is what settles it
 *
 * Two invitations accepted in the same second both read the same set of taken ids and can draw the
 * same free number. There is no lock that makes that impossible without serialising every admin
 * creation, so the design accepts the collision and relies on `admin_profiles_staff_id_idx` to
 * reject the loser, who then draws again.
 *
 * Random ids make that race RARER than the old sequence did — two sequential allocations reading the
 * same high-water mark collided every time, whereas two random draws from 10,000 almost never do —
 * but rarer is not impossible, so the index is still what settles it.
 *
 * That is the correct trade because of what the alternative costs. Sharing an id would mean two
 * officers' actions are indistinguishable in an immutable trail — unfixable after the fact, and
 * precisely the thing a staff ID exists to prevent. A handful of retries under contention is
 * nothing against that.
 *
 * ## Why a profile is never deleted when an admin is demoted
 *
 * Audit rows carry the staff ID, and a compliance queue shows the reviewing officer by it. If the
 * profile vanished when somebody left, every historical line naming them would stop resolving, and
 * the trail would get quieter over time — the opposite of what it is for. So demotion clears the
 * PRIVILEGE (the booleans on `users`) and sets `status = SUSPENDED` here. The record stays.
 */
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

/** The privilege snapshot stored on the profile. Mirrors `adminRoleOf` in routes.ts. */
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

/** The profile for one admin, or null. */
export async function profileForUser(userId: string): Promise<AdminProfile | null> {
  if (!userId) return null;
  const [row] = await db.select().from(adminProfiles).where(eq(adminProfiles.userId, userId));
  return row ?? null;
}

/** The profile behind a staff ID, for resolving an audit line or a queue entry back to a person. */
export async function profileForStaffId(staffId: string): Promise<AdminProfile | null> {
  if (!staffId) return null;
  const [row] = await db.select().from(adminProfiles).where(eq(adminProfiles.staffId, staffId));
  return row ?? null;
}

/**
 * Staff IDs for a set of admin user ids, in one query.
 *
 * For queues that list many entries. The alternative — a lookup per row — is the N+1 that turns a
 * review queue into a timeout, which is how the security queue became unloadable once already.
 */
export async function staffIdsForUsers(userIds: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(userIds.filter((id): id is string => !!id))];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({ userId: adminProfiles.userId, staffId: adminProfiles.staffId })
    .from(adminProfiles)
    .where(inArray(adminProfiles.userId, unique));
  return new Map(rows.map((r) => [r.userId, r.staffId]));
}

/** How many attempts allocation makes before giving up. See the docblock on contention. */
const ALLOCATION_ATTEMPTS = 8;

/**
 * Every staff ID ever issued — from the profiles, the ids they have retired, AND the audit trail.
 *
 * ## Why the audit trail is part of the answer
 *
 * Taking the maximum over `admin_profiles` alone cannot prevent reuse, because a deleted row takes
 * its id with it: delete a profile and that id becomes drawable again for somebody else.
 * The trail then contains actions by two different officers under one identity, in a table that
 * cannot be corrected.
 *
 * Nothing in the design deletes a profile — a demotion sets `SUSPENDED` precisely so the id keeps
 * resolving — but "no code path does this" is not the same as "this cannot happen". Rows get removed
 * by hand during incidents, and by a restore from a partial backup.
 *
 * `admin_audit_logs` is the one place that genuinely cannot lose an id: it is append-only and
 * UPDATE/DELETE-blocked by a database trigger. So the high-water mark is taken over the union. An
 * officer who ever acted can never have their number reissued, whatever happens to the staffing
 * table. One who never acted may — and that is harmless, because no audit line names them.
 *
 * ## Cost
 *
 * Two reads, on admin onboarding, which happens a handful of times a year. The DISTINCT is bounded
 * by the number of ids ever issued — tens — not by the size of the trail, and
 * `admin_audit_logs_staff_id_idx` covers the second query.
 */
async function issuedStaffIds(): Promise<string[]> {
  /*
   * ── NO PREFIX FILTER ANY MORE ──────────────────────────────────────────────
   *
   * This read `LIKE 'PP-2026-%'`, because ids were a per-year sequence and only that year's ids
   * could collide. Ids are now drawn at random from one flat space, so EVERY id ever issued is a
   * possible collision — including the `PP-YYYY-NNNN` ids retired by the format change, which are
   * still sitting in the audit trail naming real actions.
   *
   * Reissuing one of those would put two officers behind one identity in a table that cannot be
   * corrected. So the query is unfiltered: the whole staff roll, the ids it has retired, and every
   * distinct id in the trail. The roll is tens of rows; being thorough costs nothing.
   */
  const fromProfiles = await db
    .select({ staffId: adminProfiles.staffId, previous: adminProfiles.previousStaffIds })
    .from(adminProfiles);

  /*
   * `.catch` so a missing column or a restricted table degrades to profile-only allocation rather
   * than blocking admin onboarding. Weaker, and still correct for every case except a deleted
   * profile — the exact trade-off worth making when the alternative is nobody can be onboarded.
   */
  const fromAudit = await db
    .selectDistinct({ staffId: adminAuditLogs.adminStaffId })
    .from(adminAuditLogs)
    .catch((err: any) => {
      console.error(`[AdminProfiles] could not read issued ids from the audit trail: ${err?.message}`);
      return [] as { staffId: string | null }[];
    });

  return [
    ...fromProfiles.map((r) => r.staffId),
    /*
     * The ids each profile used to hold. This is what keeps a retired id out of circulation: the
     * audit read above would usually cover it, but only for an officer who has actually DONE
     * something, and a renumbered admin who never acted would otherwise have their old id handed to
     * a new colleague — making the two indistinguishable if the first one's history is ever restored.
     */
    ...fromProfiles.flatMap((r) => (Array.isArray(r.previous) ? r.previous.map(String) : [])),
    ...fromAudit.map((r) => r.staffId).filter((s): s is string => !!s),
  ].filter((s): s is string => !!s);
}

/**
 * Is this a unique-constraint violation?
 *
 * Checked down the cause chain and over the stringified error, not just `err.code`. Drizzle wraps the
 * driver's error in a `DrizzleQueryError` whose own message is "Failed query: insert into …" and whose
 * own `code` is undefined — so the obvious `err.code === "23505"` test silently never matched, and the
 * retry loop this exists to drive re-threw instead of retrying. Found by the concurrency test.
 */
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
  /** The staff ID of the admin doing the issuing, when there is one. */
  createdByStaffId?: string | null;
  /**
   * Kept for callers, and no longer read.
   *
   * The id used to embed the onboarding year, so allocation needed a clock. Random ids carry no
   * date, so nothing here depends on the time any more. Left in the interface rather than removed
   * because several call sites pass it and dropping it would be a churn-only change.
   */
  now?: Date;
}

/**
 * Issue a staffing record, drawing a staff ID that has never been issued before.
 *
 * Returns the existing profile unchanged if the admin already has one — creation is idempotent per
 * user, because the invite-accept and role-grant paths can both reach it for the same person and
 * neither should mint a second identity.
 */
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
      /*
       * A unique violation is either the staff ID (somebody else took this number — retry) or the
       * user id (a concurrent request created this admin's profile — return theirs). Distinguished
       * by re-reading rather than by parsing the constraint name out of the driver's message, which
       * differs between Postgres and PGlite.
       */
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

/**
 * Bring an existing admin's profile into being if it is missing, deriving what it can.
 *
 * The safety net behind the two creation paths. An admin can come into existence in ways that do not
 * pass through an invitation — the bootstrap super-admin from `ADMIN_USER_ID`, a role granted before
 * this feature shipped, a row edited by hand during an incident. Any of those would otherwise act
 * with no staff ID, and their audit lines would be the anonymous ones.
 *
 * `UNASSIGNED` and the derived name are deliberately visible as gaps rather than plausible-looking
 * defaults, so the console can prompt somebody to complete the record. Inventing a department would
 * make an incomplete staffing record indistinguishable from a finished one.
 */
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

/**
 * Keep the recorded role in step when privilege changes.
 *
 * The profile's `roleId` is a staffing snapshot, never the permission check — that reads the booleans
 * on `users` on every request. Refreshing it here keeps the staffing record honest without ever
 * becoming a second source of authority, which is the failure mode where somebody keeps access after
 * being demoted because one of two places was updated.
 */
export async function refreshProfileRole(userId: string, roleId: string): Promise<void> {
  await db
    .update(adminProfiles)
    .set({ roleId, updatedAt: new Date() })
    .where(eq(adminProfiles.userId, userId));
}

/**
 * Suspend or restore console access.
 *
 * Deliberately does not touch `users.isSuspended`. An admin is also a customer here, so that flag
 * freezes their wallet — using it to revoke a console would make an HR action confiscate somebody's
 * own money.
 */
export async function setAdminStatus(userId: string, status: AdminStatus): Promise<void> {
  if (!isAdminStatus(status)) throw new Error(`Not a known admin status: ${status}`);
  await db
    .update(adminProfiles)
    .set({ status, updatedAt: new Date() })
    .where(eq(adminProfiles.userId, userId));
}

/**
 * Fix a staff name at first admin-console sign-in.
 *
 * ## Why here
 *
 * `setAdminSessionCookie` is the single choke point every admin-console session passes through — it is
 * issued only after a completed two-factor step. Stamping the lock there means the rule is enforced
 * once, in the place that already means "this person has signed in", rather than in the three separate
 * auth paths that each write `lastLoginAt`.
 *
 * ## What "after their first sign-in" means in practice
 *
 * Worth stating plainly rather than implying more than it does. In the invite flow the invitee types
 * their own name on the acceptance form and is signed in immediately afterwards, so the window in
 * which they can correct it themselves is effectively zero — which is what "staff can't edit or change
 * their details, enforce that" asks for.
 *
 * The window is real for the OTHER route in: an existing customer promoted with
 * `PATCH /api/admin/users/:id/role`, whose profile is created from their customer name without them
 * being present. If they have not signed in to the console yet, that derived name is still theirs to
 * fix; once they have, it is not.
 *
 * `void`-safe: a failure here must never block an admin from signing in. Worst case the lock is
 * stamped on their next sign-in instead, and the column is only ever set — never cleared — so a missed
 * stamp cannot unlock anything.
 */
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

/** Update the editable staffing fields. Staff ID and user id are never editable. */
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

/** Every staffing record, for the admin-staff screen. Newest ids last, so the list reads as a roll. */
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

  /*
   * `isAdminNow` is computed from `users`, not from `status`.
   *
   * The two can legitimately disagree — a profile is kept after somebody is demoted so that old
   * audit lines still resolve — and showing the live privilege alongside the staffing status is what
   * makes that visible rather than confusing. A screen that showed only `status` would present a
   * demoted admin as ACTIVE.
   */
  return rows.map((r) => ({
    ...r.profile,
    isAdminNow: !!(r.isAdmin || r.isSuperAdmin),
    loginEmail: r.loginEmail ?? null,
  }));
}

/** Count of admins missing a department, so the console can prompt for the gap the backfill left. */
export async function incompleteProfileCount(): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(adminProfiles)
    .where(and(eq(adminProfiles.department, "UNASSIGNED"), eq(adminProfiles.status, "ACTIVE")));
  return Number(row?.n ?? 0);
}

export { ADMIN_STATUSES };

