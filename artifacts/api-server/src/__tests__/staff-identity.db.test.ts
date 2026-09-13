/**
 * The standalone staff identity, against a real Postgres planner (pglite).
 *
 * ## Why this database has NO `users` table
 *
 * That absence is the test. The schema below creates only the `staff_*` tables — there is no
 * customer table in this database at all — and every staff operation still works: create an
 * account, verify a password, read roles, suspend, count super-admins. If any part of staff
 * authentication reached into `users`, these tests would fail with a missing-relation error. They
 * pass, which is the proof that the staff identity is genuinely independent of the customer table.
 *
 * Properties proven here:
 *   1. A staff member can exist without a customer account.       (no users table, account works)
 *   4. A person can independently hold both identities.           (staff row has no user linkage)
 *   5. Staff suspension immediately prevents staff access.        (re-read → staffConsoleAccess)
 *   6. Customer wallet/KYC state has no effect on staff auth.     (there is no customer state here)
 *   3. Staff permissions come only from the staff role system.    (roles → permissions)
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const { staffIdentityCommands } = await import("../migrate_staff_identity");
const staffAccounts = await import("../staff/staffAccounts");
const { permissionsForRoles } = await import("../staff/staffPermissions");

beforeAll(async () => {
  // Create ONLY the staff tables — deliberately no `users` table exists in this database.
  for (const sql of staffIdentityCommands()) {
    await client.exec(sql);
  }
});

beforeEach(async () => {
  await client.exec(
    `TRUNCATE staff_accounts, staff_webauthn_credentials, staff_webauthn_challenges, staff_invites, staff_audit_logs RESTART IDENTITY;`,
  );
});

describe("a staff account exists without any customer account (properties 1 & 6)", () => {
  it("creates, finds and authenticates a staff account with no users table present", async () => {
    const created = await staffAccounts.createStaffAccount({
      email: "Finance.Lead@PulsePay.com.ng",
      fullName: "Finance Lead",
      department: "FINANCE",
      roles: ["finance"],
      password: "correct horse battery",
    });

    expect(created.staffId).toMatch(/^PP\d{4}$/);
    expect(created.status).toBe("ACTIVE");
    // Email is stored lower-cased so lookup is case-insensitive.
    expect(created.email).toBe("finance.lead@pulsepay.com.ng");

    const byEmail = await staffAccounts.getStaffAccountByEmail("finance.lead@pulsepay.com.ng");
    expect(byEmail?.id).toBe(created.id);

    // Password verifies against the stored bcrypt hash; a wrong one does not.
    expect(await staffAccounts.verifyPassword("correct horse battery", byEmail!.passwordHash)).toBe(true);
    expect(await staffAccounts.verifyPassword("wrong", byEmail!.passwordHash)).toBe(false);
  });

  it("an INVITED account has no password and cannot authenticate", async () => {
    const invited = await staffAccounts.createStaffAccount({
      email: "pending@pulsepay.com.ng",
      fullName: "Pending Hire",
      department: "SUPPORT",
      roles: ["support"],
    });
    expect(invited.status).toBe("INVITED");
    expect(invited.passwordHash).toBeNull();
    expect(await staffAccounts.verifyPassword("anything", invited.passwordHash)).toBe(false);
    expect(staffAccounts.staffConsoleAccess(invited).ok).toBe(false);
  });
});

describe("staff permissions come only from the staff role system (property 3)", () => {
  it("derives permissions from the stored roles array, nothing else", async () => {
    const support = await staffAccounts.createStaffAccount({
      email: "support@pulsepay.com.ng",
      fullName: "Support Agent",
      department: "SUPPORT",
      roles: ["support"],
      password: "supportpass1",
    });
    const identity = staffAccounts.toStaffIdentity(support);
    expect(identity.roles).toEqual(["support"]);

    const perms = permissionsForRoles(identity.roles);
    expect(perms.has("customers.read")).toBe(true);
    expect(perms.has("refunds.approve")).toBe(false); // support is not finance
  });
});

describe("editing a staff record (name/department) and roles are separate, audited changes", () => {
  it("updates name and department without touching roles", async () => {
    const acct = await staffAccounts.createStaffAccount({
      email: "editme@pulsepay.com.ng",
      fullName: "Wrong Name",
      department: "UNASSIGNED",
      roles: ["support"],
      password: "editpass12345",
    });
    await staffAccounts.setStaffProfile(acct.id, { fullName: "Correct Name", department: "COMPLIANCE" });
    const after = await staffAccounts.getStaffAccountById(acct.id);
    expect(after?.fullName).toBe("Correct Name");
    expect(after?.department).toBe("COMPLIANCE");
    // Roles are untouched by a profile edit — privilege changes go through setStaffRoles only.
    expect(staffAccounts.toStaffIdentity(after!).roles).toEqual(["support"]);
  });

  it("changing roles replaces the role set (the whole of the account's authority)", async () => {
    const acct = await staffAccounts.createStaffAccount({
      email: "promote@pulsepay.com.ng",
      fullName: "To Promote",
      department: "FINANCE",
      roles: ["support"],
      password: "promopass1234",
    });
    await staffAccounts.setStaffRoles(acct.id, ["finance", "compliance"]);
    const after = await staffAccounts.getStaffAccountById(acct.id);
    expect(staffAccounts.toStaffIdentity(after!).roles).toEqual(["finance", "compliance"]);
  });
});

describe("suspension immediately prevents staff access (property 5)", () => {
  it("flips staffConsoleAccess on the very next read of the row", async () => {
    const acct = await staffAccounts.createStaffAccount({
      email: "ops@pulsepay.com.ng",
      fullName: "Ops",
      department: "OPERATIONS",
      roles: ["operations"],
      password: "opspass12345",
    });
    expect(staffAccounts.staffConsoleAccess(acct).ok).toBe(true);

    await staffAccounts.setStaffStatus(acct.id, "SUSPENDED", { reason: "offboarding", byStaffId: "PP0001" });

    // The gate re-reads the row every request; here we simulate that next read.
    const reread = await staffAccounts.getStaffAccountById(acct.id);
    const decision = staffAccounts.staffConsoleAccess(reread);
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.code).toBe("STAFF_SUSPENDED");
    expect(reread?.suspendedReason).toBe("offboarding");
  });
});

describe("dual, independent identities (property 4)", () => {
  it("the staff row carries no link to any customer identity", async () => {
    // A person whose customer email happens to be the same string still has a staff identity that
    // is a wholly separate row with no user_id — there is no column to point at a customer with.
    const acct = await staffAccounts.createStaffAccount({
      email: "jane@pulsepay.com.ng",
      fullName: "Jane Doe",
      department: "COMPLIANCE",
      roles: ["compliance"],
      password: "janepass12345",
    });
    const cols = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'staff_accounts'`,
    );
    const names = cols.rows.map((r) => r.column_name);
    expect(names).not.toContain("user_id");
    expect(names).toContain("roles");
    expect(acct.email).toBe("jane@pulsepay.com.ng");
  });

  it("counts other active super-admins correctly for the last-super-admin guard", async () => {
    const a = await staffAccounts.createStaffAccount({
      email: "boss1@pulsepay.com.ng",
      fullName: "Boss One",
      department: "EXECUTIVE",
      roles: ["super_admin"],
      password: "bosspass12345",
    });
    const b = await staffAccounts.createStaffAccount({
      email: "boss2@pulsepay.com.ng",
      fullName: "Boss Two",
      department: "EXECUTIVE",
      roles: ["super_admin"],
      password: "bosspass67890",
    });

    // Excluding A, there is one other active super-admin (B).
    expect(await staffAccounts.countOtherActiveSuperAdmins(a.id)).toBe(1);

    // Suspend B → excluding A, there are now zero others: demoting A must be refused upstream.
    await staffAccounts.setStaffStatus(b.id, "SUSPENDED");
    expect(await staffAccounts.countOtherActiveSuperAdmins(a.id)).toBe(0);
  });

  it("rejects a duplicate email (one staff identity per corporate address)", async () => {
    await staffAccounts.createStaffAccount({
      email: "dupe@pulsepay.com.ng",
      fullName: "First",
      department: "SUPPORT",
      roles: ["support"],
      password: "firstpass123",
    });
    await expect(
      staffAccounts.createStaffAccount({
        email: "dupe@pulsepay.com.ng",
        fullName: "Second",
        department: "SUPPORT",
        roles: ["support"],
        password: "secondpass123",
      }),
    ).rejects.toThrow();
  });
});
