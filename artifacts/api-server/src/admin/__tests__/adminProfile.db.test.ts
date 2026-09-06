/**
 * Issuing staff IDs against a real database.
 * ─────────────────────────────────────────────────────────────────────────────
 * `staffId.test.ts` covers the format. This covers the part that needs a database and cannot be
 * reasoned about from the format alone: two admins created at the same instant must not end up
 * sharing an identity in an immutable audit trail.
 *
 * Allocation deliberately does not lock. It reads the highest id issued this year, inserts, and lets
 * `admin_profiles_staff_id_idx` reject a loser who then retries. The alternative — serialising every
 * admin creation — buys nothing, because the failure being prevented is not slowness, it is two
 * officers whose actions become indistinguishable for ever.
 */
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const {
  ensureAdminProfile,
  issueAdminProfile,
  listAdminProfiles,
  profileForStaffId,
  profileForUser,
  refreshProfileRole,
  roleIdForFlags,
  setAdminStatus,
  staffIdsForUsers,
  updateAdminProfile,
} = await import("../adminProfile.js");

/**
 * Only the columns these tests touch.
 *
 * `users` here is a stand-in, not the real schema — this suite is about `admin_profiles`, and
 * mirroring every customer column would make it fail whenever an unrelated one is added.
 */
beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id varchar PRIMARY KEY,
      email varchar,
      first_name varchar,
      last_name varchar,
      is_admin boolean NOT NULL DEFAULT false,
      is_super_admin boolean NOT NULL DEFAULT false,
      is_finance_admin boolean NOT NULL DEFAULT false,
      is_compliance_admin boolean NOT NULL DEFAULT false,
      is_support_admin boolean NOT NULL DEFAULT false,
      is_card_admin boolean NOT NULL DEFAULT false
    );
    CREATE TABLE admin_profiles (
      id serial PRIMARY KEY,
      staff_id text NOT NULL,
      user_id varchar NOT NULL REFERENCES users(id),
      full_name text NOT NULL,
      corporate_email text NOT NULL,
      department text NOT NULL,
      status text NOT NULL DEFAULT 'ACTIVE',
      role_id text NOT NULL,
      created_by_staff_id text,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX admin_profiles_staff_id_idx ON admin_profiles (staff_id);
    CREATE UNIQUE INDEX admin_profiles_user_id_idx ON admin_profiles (user_id);
    /*
     * Allocation reads the audit trail as well as the profiles, because the trail is the one place an
     * issued id cannot be deleted from. See issuedThisYear in adminProfile.ts.
     */
    CREATE TABLE admin_audit_logs (
      id serial PRIMARY KEY,
      log_id uuid DEFAULT gen_random_uuid(),
      admin_id text NOT NULL,
      admin_staff_id text,
      admin_email text NOT NULL,
      admin_role text NOT NULL,
      action text NOT NULL,
      category text NOT NULL,
      target_id text,
      target_type text,
      details text,
      ip_address text,
      user_agent text,
      created_at timestamp DEFAULT now()
    );
  `);
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await client.exec(`DELETE FROM admin_audit_logs; DELETE FROM admin_profiles; DELETE FROM users;`);
});

async function makeUser(id: string, over: Record<string, unknown> = {}) {
  const cols = {
    email: `${id}@pulsepay.com.ng`,
    first_name: "Ada",
    last_name: "Obi",
    is_admin: true,
    is_super_admin: false,
    ...over,
  };
  await client.query(
    `INSERT INTO users (id, email, first_name, last_name, is_admin, is_super_admin)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, cols.email, cols.first_name, cols.last_name, cols.is_admin, cols.is_super_admin],
  );
}

const NOW = new Date(Date.UTC(2026, 8, 6));

const base = {
  fullName: "Ada Obi",
  corporateEmail: "ada@pulsepay.com.ng",
  department: "COMPLIANCE" as const,
  roleId: "COMPLIANCE",
  now: NOW,
};

describe("issuing a staff ID", () => {
  it("allocates the first id of the year", async () => {
    await makeUser("u1");
    const profile = await issueAdminProfile({ ...base, userId: "u1" });
    expect(profile.staffId).toBe("PP-2026-0001");
    expect(profile.status).toBe("ACTIVE");
    expect(profile.department).toBe("COMPLIANCE");
  });

  it("allocates sequentially", async () => {
    for (const id of ["u1", "u2", "u3"]) await makeUser(id);
    const ids: string[] = [];
    for (const id of ["u1", "u2", "u3"]) {
      ids.push((await issueAdminProfile({ ...base, userId: id })).staffId);
    }
    expect(ids).toEqual(["PP-2026-0001", "PP-2026-0002", "PP-2026-0003"]);
  });

  it("is idempotent per admin — a second call returns the same id, not a new one", async () => {
    /*
     * The invite-accept and role-grant paths can both reach this for the same person. A second
     * identity for one officer would split their actions across two ids in the trail.
     */
    await makeUser("u1");
    const first = await issueAdminProfile({ ...base, userId: "u1" });
    const second = await issueAdminProfile({ ...base, userId: "u1", fullName: "Someone Else" });
    expect(second.staffId).toBe(first.staffId);
    expect(second.fullName).toBe("Ada Obi");
    const rows = await client.query(`SELECT count(*)::int AS n FROM admin_profiles`);
    expect((rows.rows[0] as any).n).toBe(1);
  });

  it("never reuses the number of an officer who has acted, even if their profile is deleted", async () => {
    /*
     * THE rule allocation exists to protect, and the reason the audit trail is consulted.
     *
     * Taking the maximum over `admin_profiles` alone cannot survive a deleted row — the number goes
     * with it and gets handed to somebody else, so an append-only table ends up containing two
     * different officers' actions under one identity, unfixably.
     *
     * Nothing in the design deletes a profile. But rows get removed by hand during incidents and by
     * partial restores, and `admin_audit_logs` is UPDATE/DELETE-blocked by a trigger — so it is the
     * one record of an issued id that cannot be lost.
     */
    for (const id of ["u1", "u2"]) await makeUser(id);
    await issueAdminProfile({ ...base, userId: "u1" }); // 0001
    const second = await issueAdminProfile({ ...base, userId: "u2" }); // 0002
    expect(second.staffId).toBe("PP-2026-0002");

    // u2 acted. That is what makes their number permanently theirs.
    await client.query(
      `INSERT INTO admin_audit_logs (admin_id, admin_staff_id, admin_email, admin_role, action, category)
       VALUES ('u2', 'PP-2026-0002', 'u2@pulsepay.com.ng', 'COMPLIANCE', 'KYC_APPROVED', 'KYC')`,
    );
    await client.query(`DELETE FROM admin_profiles WHERE user_id = 'u2'`);

    await makeUser("u3");
    const third = await issueAdminProfile({ ...base, userId: "u3" });
    // 0003, not the vacated 0002.
    expect(third.staffId).toBe("PP-2026-0003");
  });

  it("may reuse the number of a deleted profile that never acted, which is harmless", async () => {
    /*
     * Stated rather than left ambiguous. If no audit line names an id, reissuing it cannot make two
     * officers indistinguishable — there is nothing to be indistinguishable in. Pretending otherwise
     * would mean carrying a separate high-water table for no benefit.
     */
    for (const id of ["u1", "u2"]) await makeUser(id);
    await issueAdminProfile({ ...base, userId: "u1" });
    await issueAdminProfile({ ...base, userId: "u2" });
    await client.query(`DELETE FROM admin_profiles WHERE user_id = 'u2'`);

    await makeUser("u3");
    expect((await issueAdminProfile({ ...base, userId: "u3" })).staffId).toBe("PP-2026-0002");
  });

  it("gives concurrent creations distinct ids", async () => {
    /*
     * The race the unique index settles. Six admins created together must produce six different ids —
     * one of them retrying is fine, two of them sharing an id is not.
     */
    const ids = ["c1", "c2", "c3", "c4", "c5", "c6"];
    for (const id of ids) await makeUser(id);

    const issued = await Promise.all(
      ids.map((id) => issueAdminProfile({ ...base, userId: id })),
    );
    const staffIds = issued.map((p) => p.staffId);
    expect(new Set(staffIds).size).toBe(ids.length);
    for (const s of staffIds) expect(s).toMatch(/^PP-2026-\d{4}$/);
  });

  it("keeps the year from the clock it is given", async () => {
    await makeUser("u1");
    const profile = await issueAdminProfile({
      ...base,
      userId: "u1",
      now: new Date(Date.UTC(2031, 0, 2)),
    });
    expect(profile.staffId).toBe("PP-2031-0001");
  });

  it("numbers each year independently", async () => {
    for (const id of ["a", "b"]) await makeUser(id);
    await issueAdminProfile({ ...base, userId: "a", now: new Date(Date.UTC(2026, 5, 1)) });
    const next = await issueAdminProfile({ ...base, userId: "b", now: new Date(Date.UTC(2027, 5, 1)) });
    expect(next.staffId).toBe("PP-2027-0001");
  });

  it("records who issued it", async () => {
    for (const id of ["boss", "hire"]) await makeUser(id);
    const boss = await issueAdminProfile({ ...base, userId: "boss" });
    const hire = await issueAdminProfile({
      ...base,
      userId: "hire",
      createdByStaffId: boss.staffId,
    });
    expect(hire.createdByStaffId).toBe(boss.staffId);
  });

  it("refuses a department outside the list", async () => {
    await makeUser("u1");
    await expect(
      issueAdminProfile({ ...base, userId: "u1", department: "MARKETING" as any }),
    ).rejects.toThrow(/department/i);
  });
});

describe("looking one up", () => {
  it("resolves by user and by staff ID", async () => {
    await makeUser("u1");
    const created = await issueAdminProfile({ ...base, userId: "u1" });
    expect((await profileForUser("u1"))?.staffId).toBe(created.staffId);
    expect((await profileForStaffId(created.staffId))?.userId).toBe("u1");
  });

  it("returns null rather than throwing for an unknown one", async () => {
    expect(await profileForUser("nobody")).toBeNull();
    expect(await profileForUser("")).toBeNull();
    expect(await profileForStaffId("PP-2026-9999")).toBeNull();
  });

  it("resolves many users in one query, for queues", async () => {
    /*
     * A per-row lookup in a review queue is the N+1 that turned the security queue into a timeout
     * once already.
     */
    for (const id of ["u1", "u2", "u3"]) await makeUser(id);
    await issueAdminProfile({ ...base, userId: "u1" });
    await issueAdminProfile({ ...base, userId: "u3" });

    const map = await staffIdsForUsers(["u1", "u2", "u3", "u1", ""]);
    expect(map.get("u1")).toBe("PP-2026-0001");
    expect(map.get("u3")).toBe("PP-2026-0002");
    // u2 has no profile — absent rather than a fabricated id.
    expect(map.has("u2")).toBe(false);
  });

  it("returns an empty map for an empty request, without querying", async () => {
    expect((await staffIdsForUsers([])).size).toBe(0);
  });
});

describe("ensureAdminProfile", () => {
  it("issues one for an admin who has none", async () => {
    await makeUser("u1", { first_name: "Chidi", last_name: "Nwosu" });
    const [row] = (await client.query(`SELECT * FROM users WHERE id = 'u1'`)).rows as any[];
    const profile = await ensureAdminProfile({
      id: "u1",
      email: row.email,
      firstName: row.first_name,
      lastName: row.last_name,
      isAdmin: true,
    });
    expect(profile?.staffId).toBe("PP-2026-0001");
    expect(profile?.fullName).toBe("Chidi Nwosu");
    /*
     * `UNASSIGNED`, honestly. Nobody was asked for a department on this path, and inventing one would
     * put a fabricated fact into a staffing record — the console shows this as needing completion.
     */
    expect(profile?.department).toBe("UNASSIGNED");
  });

  it("falls back to the email local part rather than a placeholder", async () => {
    /*
     * A column full of "Admin" satisfies NOT NULL without the field ever being filled in, and a staff
     * ID that resolves to "Admin" resolves to nobody.
     */
    await makeUser("u1", { first_name: null, last_name: null, email: "ops.lead@pulsepay.com.ng" });
    const profile = await ensureAdminProfile({
      id: "u1",
      email: "ops.lead@pulsepay.com.ng",
      isAdmin: true,
    });
    expect(profile?.fullName).toBe("ops.lead");
  });

  it("gives nothing to a non-admin", async () => {
    // A staff ID is for officers. Issuing one to a customer would put them on the compliance roll.
    await makeUser("u1", { is_admin: false });
    expect(await ensureAdminProfile({ id: "u1", isAdmin: false, isSuperAdmin: false })).toBeNull();
    expect(await profileForUser("u1")).toBeNull();
  });

  it("returns the existing profile untouched", async () => {
    await makeUser("u1");
    const first = await issueAdminProfile({ ...base, userId: "u1" });
    const again = await ensureAdminProfile({ id: "u1", isAdmin: true, firstName: "Zzz" });
    expect(again?.staffId).toBe(first.staffId);
    expect(again?.department).toBe("COMPLIANCE");
  });
});

describe("status and role", () => {
  it("suspends and restores console access", async () => {
    await makeUser("u1");
    await issueAdminProfile({ ...base, userId: "u1" });
    await setAdminStatus("u1", "SUSPENDED");
    expect((await profileForUser("u1"))?.status).toBe("SUSPENDED");
    await setAdminStatus("u1", "ACTIVE");
    expect((await profileForUser("u1"))?.status).toBe("ACTIVE");
  });

  it("refuses a status outside the list", async () => {
    await makeUser("u1");
    await issueAdminProfile({ ...base, userId: "u1" });
    await expect(setAdminStatus("u1", "DELETED" as any)).rejects.toThrow(/status/i);
  });

  it("keeps the recorded role in step without becoming a second source of authority", async () => {
    /*
     * `roleId` is a staffing snapshot. The permission check reads the booleans on `users` every
     * request — two sources of truth is how somebody keeps access after being demoted.
     */
    await makeUser("u1");
    await issueAdminProfile({ ...base, userId: "u1" });
    await refreshProfileRole("u1", "FINANCE");
    expect((await profileForUser("u1"))?.roleId).toBe("FINANCE");
  });

  it("derives a role string from the privilege flags, most privileged first", () => {
    expect(roleIdForFlags({ isSuperAdmin: true, isAdmin: true })).toBe("SUPER_ADMIN");
    expect(roleIdForFlags({ isFinanceAdmin: true, isAdmin: true })).toBe("FINANCE");
    expect(roleIdForFlags({ isComplianceAdmin: true, isAdmin: true })).toBe("COMPLIANCE");
    expect(roleIdForFlags({ isSupportAdmin: true, isAdmin: true })).toBe("SUPPORT");
    expect(roleIdForFlags({ isCardAdmin: true, isAdmin: true })).toBe("CARD");
    expect(roleIdForFlags({ isAdmin: true })).toBe("ADMIN");
    expect(roleIdForFlags(null)).toBe("UNKNOWN");
    // A super-admin who also holds finance reads as SUPER_ADMIN, the higher authority.
    expect(roleIdForFlags({ isSuperAdmin: true, isFinanceAdmin: true })).toBe("SUPER_ADMIN");
  });
});

describe("editing a record", () => {
  it("updates the completable fields", async () => {
    await makeUser("u1");
    await issueAdminProfile({ ...base, userId: "u1", department: "UNASSIGNED" as any });
    await updateAdminProfile("u1", { department: "RISK", fullName: "Ada N Obi" });
    const after = await profileForUser("u1");
    expect(after?.department).toBe("RISK");
    expect(after?.fullName).toBe("Ada N Obi");
  });

  it("does nothing when given nothing", async () => {
    await makeUser("u1");
    const before = await issueAdminProfile({ ...base, userId: "u1" });
    await updateAdminProfile("u1", {});
    expect((await profileForUser("u1"))?.updatedAt).toEqual(before.updatedAt);
  });
});

describe("the staff roll", () => {
  it("reports live privilege separately from staffing status", async () => {
    /*
     * The two legitimately disagree: a profile is kept after a demotion so old audit lines still
     * resolve. A screen showing only `status` would present a demoted admin as ACTIVE.
     */
    await makeUser("still", { is_admin: true });
    await makeUser("demoted", { is_admin: false });
    await issueAdminProfile({ ...base, userId: "still" });
    await issueAdminProfile({ ...base, userId: "demoted" });

    const roll = await listAdminProfiles();
    const byUser = new Map(roll.map((r) => [r.userId, r]));
    expect(byUser.get("still")?.isAdminNow).toBe(true);
    expect(byUser.get("demoted")?.isAdminNow).toBe(false);
    // Still ACTIVE as a staffing record — the privilege is what went away.
    expect(byUser.get("demoted")?.status).toBe("ACTIVE");
  });

  it("is ordered by staff ID, so it reads as an issue roll", async () => {
    for (const id of ["c", "a", "b"]) await makeUser(id);
    for (const id of ["c", "a", "b"]) await issueAdminProfile({ ...base, userId: id });
    const roll = await listAdminProfiles();
    expect(roll.map((r) => r.staffId)).toEqual([...roll.map((r) => r.staffId)].sort());
  });
});
