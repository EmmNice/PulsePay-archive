/**
 * `PATCH /api/auth/profile` — the other way a name can change.
 *
 * Two defects, both found while tracing "user can't even edit they name if they are granted".
 *
 * 1. WHEN NOT PERMITTED IT LIED ABOUT WHY.
 *    Name fields were silently dropped when `allowNameEdit` was false, `updateData` came out
 *    empty, and the customer received `400 "No valid fields to update"` — a message that
 *    describes a malformed request. `allowNameEdit` revokes itself on first successful use, so
 *    the most likely person to see it is somebody using a grant they have already spent, and
 *    somebody told by support that their change was approved. Either way they conclude the
 *    feature is broken.
 *
 * 2. IT VALIDATED NOTHING.
 *    Bare `.trim()`, while `POST /api/profile/change-requests` enforced a 60 character cap and
 *    a letters/spaces/hyphens/apostrophes pattern. Both write `users.firstName`, so the
 *    unlocked path was a way round the standard the reviewed path exists to uphold — and the
 *    name is sent to 9PSB, where a 4KB string is their validator's problem, discovered at the
 *    worst possible moment.
 *
 * Asserted against the source because standing up an authenticated Express request with a
 * session, `checkSuspension` and a users row costs more than it proves here: the properties
 * at stake are which branch runs and which validator it calls.
 */
import fs from "fs";
import path from "path";

import { describe, expect, it } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

/*
 * Imported dynamically, after the env line above has run.
 *
 * A static import is hoisted above it, and this module's import graph reaches `./db`, which
 * builds a connection pool at load and throws without DATABASE_URL. Same pattern as
 * psb-upgrade-approval.test.ts.
 */
const { validateName } = await import("../profileChangeRequests");

const SRC = path.resolve(__dirname, "..");
const routes = fs.readFileSync(path.join(SRC, "routes/routes.ts"), "utf8");

/** The handler body, isolated so assertions cannot pass on some other route. */
const handler = (() => {
  const start = routes.indexOf('app.patch("/api/auth/profile"');
  expect(start, "the profile PATCH route moved").toBeGreaterThan(-1);
  const end = routes.indexOf('app.patch("/api/auth/profile/avatar', start);
  return routes.slice(start, end > start ? end : start + 9000);
})();

describe("refusing a name edit says why, and says what to do instead", () => {
  it("returns a specific code rather than falling through to 'no valid fields'", () => {
    /*
     * The refusal is now a ternary with two bodies, so the code no longer follows `json({` directly.
     *
     * Staff and customers get different refusals because they have different routes out: a customer
     * files a reviewed correction request, and a staff member cannot — that queue's reviewer is a
     * compliance admin, so pointing staff at it would invite the self-approval the staff name lock-down
     * exists to prevent. Staff are sent to a super admin.
     */
    expect(handler).toContain("NAME_EDIT_NOT_ALLOWED");
    expect(handler).toContain("STAFF_NAME_LOCKED");
    expect(handler).toMatch(/res\.status\(403\)\.json\(/);
    // Whichever branch is taken, the body carries a machine-readable code and not just prose.
    expect(handler).toMatch(/code: "NAME_EDIT_NOT_ALLOWED"/);
    expect(handler).toMatch(/code: "STAFF_NAME_LOCKED"/);
  });

  it("checks whether names were submitted at all, separately from whether they are allowed", () => {
    /*
     * The distinction that fixes it. Previously "no name permission" and "no fields sent"
     * collapsed into the same empty-updateData outcome and therefore the same message.
     */
    expect(handler).toMatch(/nameFieldsSubmitted/);
    const guard = handler.indexOf("if (nameFieldsSubmitted && !nameEditAllowed)");
    expect(guard).toBeGreaterThan(-1);
    /*
     * It must refuse BEFORE the empty-updateData check, or the old misleading message wins
     * again. Anchored on the CALL, not the bare string — the string also appears in the
     * comment above the guard explaining the bug, and matching prose would make this test
     * pass on documentation rather than on behaviour.
     */
    const emptyCheck = handler.indexOf(
      'res.status(400).json({ message: "No valid fields to update" })',
    );
    expect(emptyCheck, "the empty-fields check moved").toBeGreaterThan(-1);
    expect(guard).toBeLessThan(emptyCheck);
  });

  it("points the customer at the reviewed route, which is open to everybody", () => {
    const refusal = handler.slice(handler.indexOf("NAME_EDIT_NOT_ALLOWED"), handler.indexOf("NAME_EDIT_NOT_ALLOWED") + 900);
    expect(refusal).toMatch(/correction request|review/i);
    // And covers the case that actually confuses people: a one-time grant already used.
    expect(refusal).toMatch(/already/i);
  });

  it("still lets a phone-only update through", () => {
    // Guard against over-correcting into a rule that rejects a legitimate phone change from
    // a customer who has no name permission. The refusal must be conditional on names being
    // submitted, which is what nameFieldsSubmitted is for.
    expect(handler).toMatch(/nameFieldsSubmitted\s*&&\s*!nameEditAllowed/);
  });
});

describe("the unlocked path enforces the same name rules as the reviewed path", () => {
  it("calls the shared validator rather than trimming", () => {
    expect(handler).toMatch(/validateName\(/);
    // The old behaviour: assignment straight from a trim. If this reappears the cap and the
    // character rule are bypassed again.
    expect(handler).not.toMatch(/updateData\.firstName = firstName\.trim\(\)/);
    expect(handler).not.toMatch(/updateData\.lastName = lastName\.trim\(\)/);
  });

  it("requires first and last names but lets a middle name be cleared", () => {
    expect(handler).toMatch(/required:\s*field !== "middleName"/);
  });

  it("reports an invalid name with its own code", () => {
    expect(handler).toContain("NAME_INVALID");
  });
});

describe("the shared validator is the one authority", () => {
  it("is exported, so both paths can use it", () => {
    expect(typeof validateName).toBe("function");
  });

  it("enforces the 60 character cap", () => {
    const long = "a".repeat(61);
    const result = validateName("firstName", long, { required: true });
    expect(result.ok).toBe(false);
  });

  it("rejects characters that do not belong in a name", () => {
    for (const bad of ["Ada<script>", "Ada\u0000Obi", "12345", "Ada|Obi"]) {
      expect(validateName("firstName", bad, { required: true }).ok, bad).toBe(false);
    }
  });

  it("accepts the names people actually have", () => {
    for (const good of ["Ada", "Ngozi-Amaka", "O'Brien", "Ada Obi", "José", "Ọlámidé"]) {
      const result = validateName("firstName", good, { required: true });
      expect(result.ok, good).toBe(true);
    }
  });

  it("collapses internal whitespace so two spellings do not become two names", () => {
    const result = validateName("firstName", "  Ada   Ngozi  ", { required: true });
    expect(result).toEqual({ ok: true, value: "Ada Ngozi" });
  });

  it("treats an empty middle name as a legitimate clear, not an error", () => {
    expect(validateName("middleName", "", { required: false })).toEqual({ ok: true, value: null });
  });

  it("refuses to empty a required name", () => {
    expect(validateName("lastName", "   ", { required: true }).ok).toBe(false);
  });
});
