import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const HERE = join(__dirname, "..");
const strip = (s: string): string =>
  s.replace(/^\s*\/\/.*$/gm, " ").replace(/\/\*[\s\S]*?\*\//g, " ");

const ROUTES_RAW = readFileSync(join(HERE, "routes", "routes.ts"), "utf8");
const ROUTES = strip(ROUTES_RAW);
const PROFILE = strip(readFileSync(join(HERE, "admin", "adminProfile.ts"), "utf8"));
const SCHEMA = readFileSync(join(HERE, "..", "..", "..", "lib", "db", "src", "schema", "schema.ts"), "utf8");

const routeBody = (needle: string, span = 4000): string => {
  const at = ROUTES.indexOf(needle);
  expect(at, `route not found: ${needle}`).toBeGreaterThan(-1);
  return ROUTES.slice(at, at + span);
};

describe("the self-edit exemption is gone", () => {
  it("PATCH /api/auth/profile no longer lets an admin past the name gate", () => {
    expect(ROUTES).not.toContain("callerIsAdmin || currentUser.allowNameEdit");
    expect(ROUTES).toContain("const nameEditAllowed = !!currentUser.allowNameEdit;");
  });

  it("uses callerIsAdmin only to pick the refusal wording, never to grant permission", () => {
    const body = routeBody('app.patch("/api/auth/profile"', 6000);
    expect(body).toContain("const callerIsAdmin = !!(currentUser.isAdmin);");
    const uses = [...body.matchAll(/callerIsAdmin/g)];
    expect(uses.length).toBe(2);
    expect(body).toMatch(/callerIsAdmin\s*\n?\s*\?\s*\{/);
  });

  it("spends the one-time grant for staff as well as customers", () => {
    expect(ROUTES).not.toContain("if (!callerIsAdmin) updateData.allowNameEdit = false");
    expect(ROUTES).toContain("updateData.allowNameEdit = false;");
  });

  it("tells staff where to go, and it is not the compliance queue", () => {
    const body = routeBody('app.patch("/api/auth/profile"', 6000);
    expect(body).toContain("STAFF_NAME_LOCKED");
    expect(body).toMatch(/super admin/i);
  });
});

describe("an admin cannot unlock their own name", () => {
  const body = routeBody('app.patch("/api/admin/users/:id/unlock-name-edit"');

  it("refuses a self-target", () => {
    expect(body).toContain('targetId === getUserId(req)');
    expect(body).toContain("NO_SELF_NAME_UNLOCK");
  });

  it("mounts the shared server-side target guard", () => {
    expect(body).toContain('requireNonSuperAdminTarget("id")');
  });

  it("requires a super admin to unlock a STAFF name", () => {
    expect(body).toContain("target.isAdmin &&");
    expect(body).toContain("SUPER_ADMIN_REQUIRED");
  });

  it("audits it either way", () => {
    expect(body).toMatch(/NAME_EDIT_UNLOCK/);
    expect(body).toMatch(/NAME_EDIT_RELOCK/);
  });
});

describe("the super-admin PIN cannot be reset from customer controls", () => {
  const body = routeBody('app.post("/api/admin/users/:userId/trigger-pin-reset"');

  it("mounts the shared server-side target guard", () => {
    expect(body).toContain('requireNonSuperAdminTarget("userId")');
  });
});

describe("the lock itself", () => {
  it("is a column on the staffing record, set and never cleared", () => {
    expect(SCHEMA).toContain('nameLockedAt: timestamp("name_locked_at")');
    expect(ROUTES).not.toMatch(/nameLockedAt:\s*null/);
    expect(PROFILE).not.toMatch(/nameLockedAt:\s*null/);
  });

  it("is stamped at first admin-console sign-in, in one place", () => {
    expect(PROFILE).toContain("export async function lockStaffNameOnFirstSignIn");
    expect(PROFILE).toContain("isNull(adminProfiles.nameLockedAt)");
    expect(ROUTES).toContain("void lockStaffNameOnFirstSignIn(userId);");
  });

  it("cannot block a sign-in if it fails", () => {
    expect(PROFILE).toMatch(/lockStaffNameOnFirstSignIn[\s\S]{0,600}try \{/);
  });
});

describe("role and department stay assignments", () => {
  it("are writable only behind the super-admin gate", () => {
    const staff = routeBody('app.patch("/api/admin/staff/:userId"', 2000);
    expect(staff).toContain("isSuperAdminMiddleware");
    const role = routeBody('app.patch("/api/admin/users/:id/role"', 2000);
    expect(role).toContain("isSuperAdminMiddleware");
  });

  it("have no self-service request channel", () => {
    const request = routeBody('app.post("/api/admin/me/name-change-request"', 3000);
    expect(request).not.toMatch(/\bdepartment\b/);
    expect(request).not.toMatch(/\broleId\b|\bisSuperAdmin\b/);
  });

  it("the staff id is never patchable by anybody", () => {
    const at = PROFILE.indexOf("export async function updateAdminProfile");
    expect(at).toBeGreaterThan(-1);
    const update = PROFILE.slice(at, PROFILE.indexOf("export async function", at + 10));
    expect(update).toContain("set.fullName");
    expect(update).not.toMatch(/set\.staffId|set\.userId/);
    expect(update).toMatch(/patch: \{ fullName\?: string; department\?: AdminDepartment; corporateEmail\?: string \}/);
  });
});

describe("the approval queue", () => {
  it("is super-admin gated on both the list and the decision", () => {
    expect(routeBody('app.get("/api/admin/name-change-requests"', 900)).toContain(
      "isSuperAdminMiddleware",
    );
    expect(routeBody('app.post("/api/admin/name-change-requests/:id/review"', 900)).toContain(
      "isSuperAdminMiddleware",
    );
  });

  it("claims the decision with the status in the WHERE clause", () => {
    const body = routeBody('app.post("/api/admin/name-change-requests/:id/review"', 6000);
    expect(body).toMatch(/eq\(adminNameChangeRequests\.status, "PENDING"\)/);
    expect(body).toContain("ALREADY_REVIEWED");
  });

  it("requires a reason to reject", () => {
    expect(routeBody('app.post("/api/admin/name-change-requests/:id/review"', 6000)).toContain(
      "NOTE_REQUIRED",
    );
  });

  it("writes BOTH names, so the audit trail and the profile cannot disagree", () => {
    const body = routeBody('app.post("/api/admin/name-change-requests/:id/review"', 6000);
    expect(body).toContain("updateAdminProfile(request.userId");
    expect(body).toMatch(/\.update\(users\)/);
  });

  it("records the approval as a high-severity security event", () => {
    expect(routeBody('app.post("/api/admin/name-change-requests/:id/review"', 6000)).toContain(
      "admin_staff_name_reviewed",
    );
  });
});
