/**
 * "I need my surname corrected" had no answer inside the product.
 *
 * ## What existed
 *
 * One route to a name change: `users.allow_name_edit`. An administrator flipped the flag, the
 * customer then got one self-revoking edit through `PATCH /api/auth/profile`, and the flag
 * turned itself off on save.
 *
 * Same two parties, same decision, wrong order. Three consequences:
 *
 *   1. The customer — the only person who knows what is wrong and why — had no way to say so.
 *      The Personal details screen showed nothing at all until the flag appeared, which is the
 *      reported complaint: it does not look like somewhere you can change your name, and you
 *      cannot.
 *   2. Nothing recorded what had been asked for, so the administrator setting the flag was
 *      authorising "a name change" in the abstract. The customer could then type anything.
 *   3. The grant was a blank cheque with a one-use limit, not an approval of a value.
 *
 * ## What these pin
 *
 * The decisions, not the plumbing: which fields may be asked about, what a valid value is, that
 * a BVN-owned date of birth is refused at submit rather than left in a queue for somebody to
 * approve by mistake, and that an approval applies the stored values rather than anything in the
 * approving request.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  validateChangeRequest,
  approvedPatch,
  affectsProviderIdentity,
  summariseChanges,
  waitingDays,
  dobIsProviderOwned,
  isRequestableField,
  REQUESTABLE_FIELDS,
  REASON_MIN_LENGTH,
} = await import("../profileChangeRequests");

function read(rel: string): string {
  return fs.readFileSync(path.join(__dirname, "..", rel), "utf8").replace(/\r\n/g, "\n");
}

/** Comments stripped, so nothing passes against the prose describing the change. */
function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const ROUTES = codeOnly(read("routes/routes.ts"));
const MIGRATION = read("migrate_security.ts");

const CURRENT = {
  firstName: "Adaeze",
  middleName: "Ngozi",
  lastName: "Adeyemo",
  dateOfBirth: "1995-04-12",
  dateOfBirthSource: "SELF",
};
const REASON = "My surname is spelled wrongly, it should be Adeyemi.";

describe("the field allowlist", () => {
  it("covers only the details a customer may ask about", () => {
    expect([...REQUESTABLE_FIELDS]).toEqual(["firstName", "middleName", "lastName", "dateOfBirth"]);
  });

  it.each([
    "kycTier",
    "isAdmin",
    "isSuperAdmin",
    "bvnVerified",
    "email",
    "phone",
    "balance",
    "allowNameEdit",
    "accountState",
  ])("refuses %s", (field) => {
    expect(isRequestableField(field)).toBe(false);
    const result = validateChangeRequest({
      requested: { [field]: "anything" },
      current: CURRENT,
      reason: REASON,
    });
    expect(result.ok).toBe(false);
  });

  it("names an unknown field instead of silently dropping it", () => {
    /*
     * Quietly ignoring it would leave the customer believing they had asked for something
     * nobody will ever action — and it would hide a client bug indefinitely.
     */
    const result = validateChangeRequest({
      requested: { nickname: "Ada" },
      current: CURRENT,
      reason: REASON,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("nickname");
  });

  it("refuses a request that also carries a forbidden field alongside a permitted one", () => {
    // The important direction: a valid name change must not smuggle a tier upgrade with it.
    const result = validateChangeRequest({
      requested: { lastName: "Adeyemi", kycTier: 3 },
      current: CURRENT,
      reason: REASON,
    });
    expect(result.ok).toBe(false);
  });
});

describe("what counts as a change", () => {
  it("accepts a genuine correction and reports the before and after", () => {
    const result = validateChangeRequest({
      requested: { lastName: "Adeyemi" },
      current: CURRENT,
      reason: REASON,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.changes).toEqual([
      { field: "lastName", label: "Last name", from: "Adeyemo", to: "Adeyemi" },
    ]);
  });

  it("refuses a request that restates what the account already holds", () => {
    /*
     * A no-op in a human queue is worse than an error: the reviewer approves it, nothing
     * happens, and the queue stops being trusted.
     */
    const result = validateChangeRequest({
      requested: { firstName: "Adaeze", lastName: "Adeyemo" },
      current: CURRENT,
      reason: REASON,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("already match");
  });

  it("ignores unchanged fields but keeps the changed one", () => {
    const result = validateChangeRequest({
      requested: { firstName: "Adaeze", lastName: "Adeyemi" },
      current: CURRENT,
      reason: REASON,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.changes.map((c) => c.field)).toEqual(["lastName"]);
  });

  it("treats whitespace and casing differences the way storage does", () => {
    const result = validateChangeRequest({
      requested: { lastName: "  Adeyemo  " },
      current: CURRENT,
      reason: REASON,
    });
    // Same value once trimmed — not a change.
    expect(result.ok).toBe(false);
  });

  it("collapses internal whitespace rather than storing a double space", () => {
    const result = validateChangeRequest({
      requested: { firstName: "Ada   Chi" },
      current: CURRENT,
      reason: REASON,
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.changes[0]!.to).toBe("Ada Chi");
  });

  it("lets a middle name be cleared, which is a real request", () => {
    const result = validateChangeRequest({
      requested: { middleName: "" },
      current: CURRENT,
      reason: REASON,
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.changes[0]).toMatchObject({ field: "middleName", to: null });
  });

  it("refuses an empty first or last name", () => {
    for (const field of ["firstName", "lastName"]) {
      const result = validateChangeRequest({
        requested: { [field]: "   " },
        current: CURRENT,
        reason: REASON,
      });
      expect(result.ok, `${field} must not be clearable`).toBe(false);
    }
  });
});

describe("name validation", () => {
  it("accepts Nigerian names with diacritics, hyphens and apostrophes", () => {
    for (const name of ["Ọláwálé", "N'guessan", "Ade-Bello", "Chukwu Emeka", "O.J."]) {
      const result = validateChangeRequest({
        requested: { firstName: name },
        current: CURRENT,
        reason: REASON,
      });
      expect(result.ok, `${name} must be accepted`).toBe(true);
    }
  });

  it("refuses digits and markup", () => {
    for (const name of ["Ada2", "<script>", "Ada;DROP", "Ada_Chi", "Ada@home"]) {
      const result = validateChangeRequest({
        requested: { firstName: name },
        current: CURRENT,
        reason: REASON,
      });
      expect(result.ok, `${name} must be refused`).toBe(false);
    }
  });

  it("refuses a name that does not begin with a letter", () => {
    const result = validateChangeRequest({
      requested: { firstName: "-Ada" },
      current: CURRENT,
      reason: REASON,
    });
    expect(result.ok).toBe(false);
  });

  it("bounds the length", () => {
    const result = validateChangeRequest({
      requested: { firstName: "A".repeat(61) },
      current: CURRENT,
      reason: REASON,
    });
    expect(result.ok).toBe(false);
  });
});

describe("the stated reason", () => {
  it("is required", () => {
    const result = validateChangeRequest({
      requested: { lastName: "Adeyemi" },
      current: CURRENT,
      reason: "",
    });
    expect(result.ok).toBe(false);
  });

  it("refuses a single word", () => {
    /*
     * The reviewer is being asked to change the name on a bank account and this sentence is
     * their only evidence. "fix" is not a decision anybody can make.
     */
    const result = validateChangeRequest({
      requested: { lastName: "Adeyemi" },
      current: CURRENT,
      reason: "fix",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain(String(REASON_MIN_LENGTH));
  });

  it("bounds the length", () => {
    const result = validateChangeRequest({
      requested: { lastName: "Adeyemi" },
      current: CURRENT,
      reason: "x".repeat(501),
    });
    expect(result.ok).toBe(false);
  });
});

describe("a BVN-owned date of birth", () => {
  it("is refused at submit, not left for a reviewer to approve by mistake", () => {
    /*
     * `dateOfBirthSource` exists to stop a self-entered value overwriting a verified one, and
     * the schema spells out the consequence: it "would break the BVN match on every subsequent
     * provider call and be invisible to everyone".
     *
     * So it cannot be a queue entry. The reviewer is not the person who knows that approving it
     * makes 9PSB start declining identity calls, and the failure would surface days later as
     * unrelated provider errors.
     */
    const result = validateChangeRequest({
      requested: { dateOfBirth: "1990-01-01" },
      current: { ...CURRENT, dateOfBirthSource: "BVN" },
      reason: REASON,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.field).toBe("dateOfBirth");
      // Names the actual remedy rather than just refusing.
      expect(result.message).toContain("bank");
    }
  });

  it("is detected case-insensitively", () => {
    expect(dobIsProviderOwned({ dateOfBirthSource: "bvn" })).toBe(true);
    expect(dobIsProviderOwned({ dateOfBirthSource: "BVN" })).toBe(true);
    expect(dobIsProviderOwned({ dateOfBirthSource: "SELF" })).toBe(false);
    expect(dobIsProviderOwned({ dateOfBirthSource: null })).toBe(false);
    expect(dobIsProviderOwned({})).toBe(false);
  });

  it("is changeable when the customer entered it themselves", () => {
    const result = validateChangeRequest({
      requested: { dateOfBirth: "1994-04-12" },
      current: CURRENT,
      reason: REASON,
    });
    expect(result.ok).toBe(true);
  });

  it("still has to be a plausible adult's date", () => {
    // Reuses onboarding's validateDateOfBirth rather than a second copy of the rule.
    for (const dob of ["not-a-date", "2020-01-01", "1995-02-30", "12/04/1995"]) {
      const result = validateChangeRequest({
        requested: { dateOfBirth: dob },
        current: CURRENT,
        reason: REASON,
      });
      expect(result.ok, `${dob} must be refused`).toBe(false);
    }
  });
});

describe("applying an approved request", () => {
  it("builds the patch from the stored changes", () => {
    const patch = approvedPatch([
      { field: "lastName", label: "Last name", from: "Adeyemo", to: "Adeyemi" },
      { field: "middleName", label: "Middle name", from: "Ngozi", to: null },
    ]);
    expect(patch).toEqual({ lastName: "Adeyemi", middleName: null });
  });

  it("preserves null rather than writing an empty string", () => {
    /*
     * `[firstName, middleName, lastName].join(" ")` is how the full name is composed all over
     * the product, and "" would print as a stray double space.
     */
    const patch = approvedPatch([{ field: "middleName", label: "Middle name", from: "Ngozi", to: null }]);
    expect(patch.middleName).toBeNull();
  });

  it("ignores a field that is not requestable, even if one reached storage", () => {
    const patch = approvedPatch([
      { field: "isAdmin" as any, label: "Admin", from: "false", to: "true" },
      { field: "lastName", label: "Last name", from: "A", to: "B" },
    ]);
    expect(patch).toEqual({ lastName: "B" });
    expect(patch).not.toHaveProperty("isAdmin");
  });

  it("knows when a change has to be re-synced to the providers", () => {
    /*
     * The name is not local data: it goes to 9PSB on identity calls, is pushed to the card
     * issuer by cards/kycSync.ts, is embossed on the card and printed on statements. Without a
     * re-sync the profile and the card silently disagree about who the customer is.
     */
    expect(affectsProviderIdentity([{ field: "lastName", label: "l", from: "a", to: "b" }])).toBe(true);
    expect(affectsProviderIdentity([{ field: "firstName", label: "l", from: "a", to: "b" }])).toBe(true);
    expect(affectsProviderIdentity([{ field: "middleName", label: "l", from: "a", to: "b" }])).toBe(true);
    // Only a self-entered date can be changed at all, so there is no verified record to keep
    // in step.
    expect(affectsProviderIdentity([{ field: "dateOfBirth", label: "d", from: "a", to: "b" }])).toBe(false);
  });

  it("summarises a change with both values, for the audit entry and the email", () => {
    const summary = summariseChanges([
      { field: "lastName", label: "Last name", from: "Adeyemo", to: "Adeyemi" },
      { field: "middleName", label: "Middle name", from: "Ngozi", to: null },
    ]);
    expect(summary).toContain("Last name: Adeyemo → Adeyemi");
    // The old value matters: this is the customer's only record of what changed.
    expect(summary).toContain("Middle name: Ngozi → (none)");
  });
});

describe("waitingDays", () => {
  const now = new Date("2026-09-10T12:00:00Z");
  it("counts whole days", () => {
    expect(waitingDays(new Date("2026-09-07T12:00:00Z"), now)).toBe(3);
    expect(waitingDays(new Date("2026-09-10T11:00:00Z"), now)).toBe(0);
  });
  it("never reports a negative wait", () => {
    // A row written a moment ago by a clock slightly ahead must not read as "-1 days".
    expect(waitingDays(new Date("2026-09-11T12:00:00Z"), now)).toBe(0);
  });
  it("survives a missing or unparseable timestamp", () => {
    expect(waitingDays(null, now)).toBe(0);
    expect(waitingDays("not a date", now)).toBe(0);
  });
});

describe("the endpoints", () => {
  it("the customer's submit route grants nothing but a PENDING row", () => {
    const handler = ROUTES.slice(
      ROUTES.indexOf('app.post("/api/profile/change-requests"'),
      ROUTES.indexOf('app.post("/api/profile/change-requests/:id/withdraw"'),
    );
    expect(handler).toContain('status: "PENDING"');
    expect(handler).toContain("validateChangeRequest");
    // It must never touch the users row — that is what approval is for.
    expect(handler).not.toContain("db\n          .update(users)");
    expect(handler).not.toContain("update(users)");
  });

  it("answers 409 on the one-pending constraint rather than 500", () => {
    const handler = ROUTES.slice(
      ROUTES.indexOf('app.post("/api/profile/change-requests"'),
      ROUTES.indexOf('app.post("/api/profile/change-requests/:id/withdraw"'),
    );
    // 23505 is unique_violation. A double tap is two concurrent transactions, so a pre-flight
    // SELECT cannot prevent it and the index is what actually holds.
    expect(handler).toContain('"23505"');
    expect(handler).toContain("REQUEST_ALREADY_PENDING");
  });

  it("scopes withdrawal by owner inside the predicate", () => {
    const handler = ROUTES.slice(
      ROUTES.indexOf('app.post("/api/profile/change-requests/:id/withdraw"'),
      ROUTES.indexOf('app.post("/api/auth/profile/avatar"'),
    );
    expect(handler).toContain("eq(profileChangeRequests.userId, userId)");
    expect(handler).toContain('eq(profileChangeRequests.status, "PENDING")');
  });

  describe("admin review", () => {
    const handler = ROUTES.slice(
      ROUTES.indexOf('app.post(\n    "/api/admin/profile-change-requests/:id/review"'),
      ROUTES.indexOf('app.post("/api/webhooks/swerv"'),
    );

    it("was located in the source", () => {
      expect(handler).not.toBe("");
    });

    it("is gated on the compliance role, not plain admin", () => {
      // Approving a change to the name on a bank account is identity work — the same job as
      // reading KYC documents — and the roles exist to keep that separate from moving money.
      expect(handler).toContain("isComplianceAdminMiddleware");
    });

    it("applies the STORED values, never values from the approving request", () => {
      /*
       * The whole point of inverting the old flow. An endpoint that accepted the new values
       * here would let an admin session apply something the customer never asked for and
       * nobody reviewed — which is what `allow_name_edit` amounted to.
       */
      expect(handler).toContain("approvedPatch(changes)");
      expect(handler).toContain("safeParseChanges(request.changes)");
      expect(handler).not.toMatch(/req\.body\?\.(firstName|lastName|middleName|dateOfBirth)/);
      expect(handler).not.toContain("req.body?.changes");
    });

    it("requires a reason to decline", () => {
      expect(handler).toContain('action === "REJECT" && !note');
    });

    it("refuses to decide an already-decided request", () => {
      // Two reviewers opening the queue at once is the ordinary case, not the exotic one.
      expect(handler).toContain('request.status !== "PENDING"');
      expect(handler).toContain("ALREADY_REVIEWED");
    });

    it("refuses to approve a request whose changes could not be read", () => {
      // Rather than applying an empty patch and reporting success.
      expect(handler).toContain("UNREADABLE_REQUEST");
    });

    it("schedules a name change rather than applying it", () => {
      // Approving arms the change; nameChangePromoter.ts applies it an hour later.
      expect(handler).toContain("affectsProviderIdentity(changes)");
      expect(handler).toContain("scheduleNamePatch(");
    });

    it("does NOT re-sync the providers here, because the name is not written yet", () => {
      /*
       * The ordering trap this replaced. `enqueueCardKycSync` reads the `users` row later,
       * in a worker; the name is not written until the schedule fires. Enqueueing at
       * approval time pushed the OLD name to the card issuer and then considered itself
       * done, with nothing to correct it afterwards.
       *
       * Asserted as an absence because the failure is silent: the enqueue succeeds, the
       * worker succeeds, and the card simply carries the wrong name for ever.
       */
      expect(handler).not.toContain("enqueueCardKycSync");
    });

    it("spends the one-time name-edit grant, so its card stops being offered", () => {
      // It was only ever cleared in PATCH /api/auth/profile, so a customer who went through
      // the queue instead kept the grant — and the card offering it — permanently.
      expect(handler).toContain("allowNameEdit: false");
    });

    it("audits both outcomes and tells the customer", () => {
      expect(handler).toContain('"PROFILE_CHANGE_APPROVE"');
      expect(handler).toContain('"PROFILE_CHANGE_REJECT"');
      expect(handler).toContain("notifyUser(");
      expect(handler).toContain("profileChangeApprovedEmailHtml");
      expect(handler).toContain("profileChangeRejectedEmailHtml");
    });
  });
});

describe("the table is migrated, not just declared", () => {
  it("creates it idempotently", () => {
    // Deploys do not run drizzle-kit push, so a table that exists only in schema.ts does not
    // exist in production and every one of these endpoints would 500.
    expect(MIGRATION).toContain("CREATE TABLE IF NOT EXISTS profile_change_requests");
  });

  it("enforces one pending request per customer in the database", () => {
    expect(MIGRATION).toContain("profile_change_requests_one_pending_idx");
    expect(MIGRATION).toMatch(
      /profile_change_requests_one_pending_idx[\s\S]{0,160}WHERE status = 'PENDING'/,
    );
  });

  it("indexes the queue's two access paths", () => {
    expect(MIGRATION).toContain("profile_change_requests_user_idx");
    expect(MIGRATION).toContain("profile_change_requests_status_idx");
  });
});
