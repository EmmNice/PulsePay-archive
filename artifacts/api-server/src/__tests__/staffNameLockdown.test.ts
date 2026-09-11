/**
 * A staff member cannot rename themselves.
 *
 * ## The exemption this closes
 *
 * `PATCH /api/auth/profile` read:
 *
 *     const nameEditAllowed = callerIsAdmin || currentUser.allowNameEdit;
 *
 * under a comment that said, in as many words, *"Admin editing their own profile: name always
 * allowed."* Every control built around a name — the one-time `allowNameEdit` grant, the reviewed
 * correction request, the 60-minute scheduled apply — governed customers and was waived for the people
 * whose names appear in the audit trail. An admin could rename themselves at any moment, with no
 * request, no approval and no record beyond an ordinary profile update.
 *
 * An audit line reading "Approved by Chidi Okonkwo" is worth exactly as much as the stability of that
 * name.
 *
 * There was a second door. `PATCH /api/admin/users/:id/unlock-name-edit` took its target from the URL,
 * was gated on `isAdminMiddleware` alone, and had no self-target check — so an admin could grant
 * themselves the customer unlock and rename themselves through the front door instead. Closing one
 * without the other would have achieved nothing, which is why both are pinned here.
 *
 * ## What is deliberately NOT locked
 *
 * Role and department. They were already super-admin-only and unreachable from any self-service route,
 * and that is asserted below so a future "let staff pick their department" convenience has to argue
 * with a test. There is also no request channel for them: a staff member is not the authority on which
 * department they belong to the way they are the authority on their own name, and a request path for an
 * assignment is a path for asking to be promoted.
 */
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

/** The handler body for one route registration. */
const routeBody = (needle: string, span = 4000): string => {
  const at = ROUTES.indexOf(needle);
  expect(at, `route not found: ${needle}`).toBeGreaterThan(-1);
  return ROUTES.slice(at, at + span);
};

describe("the self-edit exemption is gone", () => {
  it("PATCH /api/auth/profile no longer lets an admin past the name gate", () => {
    /*
     * THE assertion. The old expression is what the whole lock-down is about, so it is matched
     * literally — a future refactor that reintroduces it under any spelling of the same idea will trip
     * the positive assertion below instead.
     */
    expect(ROUTES).not.toContain("callerIsAdmin || currentUser.allowNameEdit");
    expect(ROUTES).toContain("const nameEditAllowed = !!currentUser.allowNameEdit;");
  });

  it("uses callerIsAdmin only to pick the refusal wording, never to grant permission", () => {
    /*
     * Stronger than checking the old comment is gone, which the first draft of this test did — and
     * which failed, because the docblock explaining the removal quotes that comment verbatim. A
     * grep-for-a-sentence assertion is worth little anyway: the behaviour could come back under a
     * different spelling.
     *
     * So this pins what `callerIsAdmin` is now FOR. It survives, because the refusal message differs
     * for staff and customers, and it must not reappear in the permission expression.
     */
    const body = routeBody('app.patch("/api/auth/profile"', 6000);
    expect(body).toContain("const callerIsAdmin = !!(currentUser.isAdmin);");
    // Its only remaining use is choosing between two 403 bodies.
    const uses = [...body.matchAll(/callerIsAdmin/g)];
    expect(uses.length).toBe(2);
    expect(body).toMatch(/callerIsAdmin\s*\n?\s*\?\s*\{/);
  });

  it("spends the one-time grant for staff as well as customers", () => {
    /*
     * The other half of the same bypass: `if (!callerIsAdmin) updateData.allowNameEdit = false;` meant
     * that even if an admin were made to hold a grant, it was never consumed — one unlock was an
     * unlimited licence.
     */
    expect(ROUTES).not.toContain("if (!callerIsAdmin) updateData.allowNameEdit = false");
    expect(ROUTES).toContain("updateData.allowNameEdit = false;");
  });

  it("tells staff where to go, and it is not the compliance queue", () => {
    /*
     * Pointing staff at `POST /api/profile/change-requests` would put them in front of a queue their
     * own colleagues review — and that table has no requester-is-not-reviewer check at all.
     */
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

  it("requires a super admin to unlock a STAFF name", () => {
    /*
     * Support unlocks customer names as routine business and that stays on `isAdminMiddleware`.
     * Unlocking a colleague's name changes the audit trail's vocabulary and belongs with whoever owns
     * the staff roll.
     */
    expect(body).toContain("target.isAdmin &&");
    expect(body).toContain("SUPER_ADMIN_REQUIRED");
  });

  it("audits it either way", () => {
    // "Who let this name change" is the first question anybody asks about a renamed staff account.
    expect(body).toMatch(/NAME_EDIT_UNLOCK/);
    expect(body).toMatch(/NAME_EDIT_RELOCK/);
  });
});

describe("the lock itself", () => {
  it("is a column on the staffing record, set and never cleared", () => {
    expect(SCHEMA).toContain('nameLockedAt: timestamp("name_locked_at")');
    // Nothing anywhere may set it back to null — that would be an unlock with no reviewer.
    expect(ROUTES).not.toMatch(/nameLockedAt:\s*null/);
    expect(PROFILE).not.toMatch(/nameLockedAt:\s*null/);
  });

  it("is stamped at first admin-console sign-in, in one place", () => {
    expect(PROFILE).toContain("export async function lockStaffNameOnFirstSignIn");
    // Only stamps a NULL, so a second sign-in cannot move the date.
    expect(PROFILE).toContain("isNull(adminProfiles.nameLockedAt)");
    // Called where every console session passes through.
    expect(ROUTES).toContain("void lockStaffNameOnFirstSignIn(userId);");
  });

  it("cannot block a sign-in if it fails", () => {
    // A staffing-record write must never be able to lock an administrator out of the console.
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
    /*
     * Deliberate. A request path for an assignment is a path for asking to be promoted, and the staff
     * member is not the authority on the answer.
     */
    const request = routeBody('app.post("/api/admin/me/name-change-request"', 3000);
    expect(request).not.toMatch(/\bdepartment\b/);
    expect(request).not.toMatch(/\broleId\b|\bisSuperAdmin\b/);
  });

  it("the staff id is never patchable by anybody", () => {
    /*
     * An immutable audit row from three years ago still names an officer by its staff id.
     *
     * Asserted against the CODE, not the docblock. The first draft checked for the sentence "Staff ID
     * and user id are never editable" in `PROFILE` — which is the comment-stripped source, so it could
     * never match. A test that reads a comment out of stripped source is a test that fails for a
     * reason unrelated to the rule.
     */
    const at = PROFILE.indexOf("export async function updateAdminProfile");
    expect(at).toBeGreaterThan(-1);
    const update = PROFILE.slice(at, PROFILE.indexOf("export async function", at + 10));
    expect(update).toContain("set.fullName");
    expect(update).not.toMatch(/set\.staffId|set\.userId/);
    // And the patch type itself does not admit them, so a caller cannot pass one.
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
    /*
     * Two reviewers pressing at once must produce one decision. Read-then-write would let both succeed
     * and the second overwrite the first's note — on a record of who agreed to what.
     */
    const body = routeBody('app.post("/api/admin/name-change-requests/:id/review"', 6000);
    expect(body).toMatch(/eq\(adminNameChangeRequests\.status, "PENDING"\)/);
    expect(body).toContain("ALREADY_REVIEWED");
  });

  it("requires a reason to reject", () => {
    // The staff member is told the outcome; "no" with no reason is not an answer.
    expect(routeBody('app.post("/api/admin/name-change-requests/:id/review"', 6000)).toContain(
      "NOTE_REQUIRED",
    );
  });

  it("writes BOTH names, so the audit trail and the profile cannot disagree", () => {
    /*
     * A staff name lives in `admin_profiles.full_name`, which audit lines resolve to, and in
     * `users.firstName/lastName`, which the person's profile shows. Updating one is how those two come
     * to differ — which is worse than either being wrong on its own.
     */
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
