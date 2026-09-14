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
  verifyNameCorrection,
  isDocumentType,
  REQUESTABLE_FIELDS,
  REASON_MIN_LENGTH,
  DOCUMENT_TYPES,
  CHANGE_REQUEST_STATUSES,
  IN_FLIGHT_STATUSES,
  VERIFICATION_FAILED_CUSTOMER_MESSAGE,
  VERIFICATION_SUCCEEDED_CUSTOMER_MESSAGE,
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
      /*
       * Names the actual remedy rather than just refusing — and names it PRECISELY.
       *
       * This used to assert the word "bank", which the message satisfied with "correct it with your
       * bank first". That reads as PulsePay relaying a message on behalf of one, which is the
       * framing removed throughout this flow. A BVN date of birth genuinely is corrected elsewhere
       * — at the enrolment — and pretending otherwise would leave the customer stuck, so the
       * assertion moved to the specific instruction instead of the vague noun.
       */
      expect(result.message).toMatch(/BVN/);
      expect(result.message).toMatch(/where you enrolled/i);
      expect(result.message).not.toMatch(/your bank\b/i);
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
  /*
   * The registration is multi-line now that the route carries multer for the supporting
   * document, so the anchor includes the newline — the same form the admin review slice
   * below already uses. An anchor that no longer matches yields an EMPTY slice, and every
   * `.not.toContain` assertion in these blocks would then pass vacuously, so each slice is
   * asserted non-empty first.
   */
  const submitHandler = () =>
    ROUTES.slice(
      ROUTES.indexOf('app.post(\n    "/api/profile/change-requests"'),
      ROUTES.indexOf('app.post("/api/profile/change-requests/:id/withdraw"'),
    );

  it("the customer's submit route grants nothing but a PENDING row", () => {
    const handler = submitHandler();
    expect(handler, "the submit route could not be located").not.toBe("");
    expect(handler).toContain('status: "PENDING"');
    expect(handler).toContain("validateChangeRequest");
    // It must never touch the users row — that is what approval is for.
    expect(handler).not.toContain("db\n          .update(users)");
    expect(handler).not.toContain("update(users)");
  });

  it("answers 409 on the one-pending constraint rather than 500", () => {
    const handler = submitHandler();
    expect(handler, "the submit route could not be located").not.toBe("");
    // 23505 is unique_violation. A double tap is two concurrent transactions, so a pre-flight
    // SELECT cannot prevent it and the index is what actually holds.
    expect(handler).toContain('"23505"');
    expect(handler).toContain("REQUEST_ALREADY_PENDING");
  });

  it("requires a supporting document, and stores it before the row exists", () => {
    /*
     * A reviewer is being asked to change the name on a bank account and the only evidence
     * used to be a sentence the customer typed.
     *
     * The ordering matters as much as the requirement: storage is a network call that can
     * fail, and a row in the review queue whose document was never stored can only be
     * resolved by rejecting a customer who did nothing wrong. So the upload happens first
     * and a storage failure records nothing.
     */
    const handler = submitHandler();
    expect(handler, "the submit route could not be located").not.toBe("");

    /*
     * `.fields([...])`, not `.single("document")`.
     *
     * A second file arrived — the customer's signed letter of authorisation — and multer can only
     * parse the body once, so the two cannot be two `.single` calls. The field NAMES are the
     * contract with both clients and are asserted here because getting one wrong means the file
     * arrives as `undefined` and the customer is told they forgot to attach it.
     */
    expect(handler).toContain('{ name: "document", maxCount: 1 }');
    expect(handler).toContain('{ name: "authorisationLetter", maxCount: 1 }');
    expect(handler).not.toContain('kycUpload.single("document")');

    expect(handler).toContain("SUPPORTING_DOCUMENT_REQUIRED_CODE");
    expect(handler).toContain("AUTHORISATION_LETTER_REQUIRED_CODE");
    expect(handler).toContain("StorageService.putKycDocument");
    expect(handler).toContain("documentKey");
    expect(handler).toContain("documentType");
    expect(handler).toContain("authorisationLetterKey");

    // Both stored BEFORE the insert, not after.
    expect(handler.indexOf("StorageService.putKycDocument")).toBeLessThan(
      handler.indexOf(".insert(profileChangeRequests)"),
    );
    expect(handler.lastIndexOf("StorageService.putKycDocument")).toBeLessThan(
      handler.indexOf(".insert(profileChangeRequests)"),
    );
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

    it("applies a name change, rather than arming it for an hour", () => {
      /*
       * Reversed deliberately. Approving used to ARM the change, on the reasoning that what a
       * payer sees must not change underneath them.
       *
       * But the payer sees 9PSB's value, not ours — a name enquiry is answered by the bank —
       * and by the time an operator approves, 9PSB have ALREADY amended it. Their confirmation
       * is the precondition for approving at all. So our copy is the one lagging, and delaying
       * it only widens the window in which we contradict the bank of record.
       *
       * The hour still applies to the self-serve `allowNameEdit` path, where nobody outside
       * this system has agreed to anything — see admin-cannot-rename-customers.test.ts.
       */
      expect(handler).toContain("affectsProviderIdentity(changes)");
      expect(handler).toContain("applyNameChangeNow(");
      expect(handler).not.toContain("scheduleNamePatch(");
    });

    it("refuses to apply a name 9PSB have not actually changed", () => {
      /*
       * The gate, and the regression behind it. Wallet 1100090640 was approved on 7 September
       * with 9PSB never having been told: `users` moved to the new name, `wallet_enquiry` kept
       * answering with the old one, and every payer who checked that account for the following
       * week was shown the name the customer was trying to leave behind. Nothing noticed,
       * because nothing compared the two.
       *
       * An approval is a claim about the outside world. `wallet_enquiry` can check it, so it
       * is never taken on trust.
       */
      expect(handler).toContain("PaymentService.getVirtualAccount(");
      expect(handler).toContain("checkProviderHoldsName(");
      expect(handler).toContain("PROVIDER_NAME_NOT_UPDATED");
    });

    it("puts a request 9PSB have not actioned back on the queue, rather than rejecting it", () => {
      /*
       * The customer has done nothing wrong and their documents are still valid — the only
       * thing missing is 9PSB. Rejecting would make them resubmit an identical request, and
       * would consume the evidence they had already provided.
       */
      expect(handler).toMatch(/status:\s*"PENDING",\s*reviewedBy:\s*null/);
    });

    it("an override is audited and requires a written reason", () => {
      /*
       * Bypassing the check is a compliance operator asserting, against the evidence, that the
       * bank's record is right. Without a reason recorded it cannot be told apart from a
       * mis-click, and this is exactly the decision an audit asks about afterwards.
       */
      expect(handler).toContain("OVERRIDE_NEEDS_NOTE");
      expect(handler).toContain('"PROFILE_CHANGE_PROVIDER_OVERRIDE"');
      expect(handler).toContain('"PROFILE_CHANGE_PROVIDER_NOT_READY"');
    });

    it("an override does not invent a wallet name", () => {
      /*
       * `confirmedWalletName` is the ONLY value ever mirrored into
       * `virtual_accounts.account_name`, and it is set only on the passing branch. An override
       * may bypass our check; it cannot make 9PSB answer something else, and writing our
       * optimistic version would tell the customer their funding screen shows a name payers
       * will not see.
       */
      expect(handler).toMatch(/confirmedWalletName = providerCheck\.heldName/);
      expect(handler).toContain("providerHeldName: confirmedWalletName");
    });

    it("re-syncs the card issuer, and only after the name is written", () => {
      /*
       * The ordering trap. `enqueueCardKycSync` reads the `users` row later, in a worker, so
       * enqueueing before the write pushes the OLD name to the issuer and then considers itself
       * done, with nothing to correct it afterwards.
       *
       * It is now safe here because it is passed to `applyNameChangeNow` as a callback, which
       * invokes it after its own UPDATE. That ordering is asserted where it lives, in
       * nameChangeApply.db.test.ts — a source-level check here could only see that the two
       * appear together.
       */
      expect(handler).toContain("enqueueCardKycSync");
      expect(handler).toContain("profile_name_change_applied");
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

  it("enforces one IN-FLIGHT request per customer in the database", () => {
    /*
     * The predicate covers PROCESSING as well as PENDING.
     *
     * `PENDING` alone was complete while it was the only undecided state. Now that an
     * approval parks a request in PROCESSING while its preconditions are re-checked, a
     * PENDING-only predicate stops blocking at exactly the wrong moment: the customer could
     * submit a second request against a name that is already mid-change, and the two would
     * race to arm different values.
     *
     * The index is dropped first because a partial index's WHERE clause cannot be altered
     * in place — without the DROP, an existing deployment would keep the old predicate and
     * `CREATE ... IF NOT EXISTS` would silently do nothing.
     */
    expect(MIGRATION).toContain("profile_change_requests_one_pending_idx");
    expect(MIGRATION).toContain("DROP INDEX IF EXISTS profile_change_requests_one_pending_idx");
    expect(MIGRATION).toMatch(
      /profile_change_requests_one_pending_idx[\s\S]{0,200}WHERE status IN \('PENDING', 'PROCESSING'\)/,
    );
    // And the DROP must come before the CREATE, or the new predicate never lands.
    expect(MIGRATION.indexOf("DROP INDEX IF EXISTS profile_change_requests_one_pending_idx"))
      .toBeLessThan(MIGRATION.lastIndexOf("profile_change_requests_one_pending_idx"));
  });

  it("adds the supporting-document columns additively", () => {
    // Nullable and IF NOT EXISTS, so rows submitted before the document became mandatory
    // remain readable and reviewable rather than failing to load.
    expect(MIGRATION).toContain("ADD COLUMN IF NOT EXISTS document_key text");
    expect(MIGRATION).toContain("ADD COLUMN IF NOT EXISTS document_type text");
    expect(MIGRATION).toContain("ADD COLUMN IF NOT EXISTS internal_failure_reason text");
  });

  it("indexes the queue's two access paths", () => {
    expect(MIGRATION).toContain("profile_change_requests_user_idx");
    expect(MIGRATION).toContain("profile_change_requests_status_idx");
  });
});


describe("the supporting document", () => {
  it("offers a closed list of provenances, with an escape hatch", () => {
    /*
     * The value is shown to a reviewer as the claimed provenance and lands in the compliance
     * record, so free text would let "NIN", "nin slip" and "National ID" all mean one thing
     * while sorting three ways.
     *
     * `OTHER` is deliberate rather than lazy: Nigerian corrections arrive with documents no
     * list anticipates — a newspaper notice, a sworn declaration on a state form, a registry
     * marriage certificate with its own layout — and a customer holding valid evidence must
     * not be blocked because the enum is short. The reviewer reads the file either way.
     */
    expect([...DOCUMENT_TYPES]).toEqual([
      "NIN_SLIP",
      "VOTERS_CARD",
      "PASSPORT",
      "DRIVERS_LICENCE",
      "COURT_AFFIDAVIT",
      "OTHER",
    ]);
    expect(DOCUMENT_TYPES).toContain("OTHER");
  });

  it("refuses anything not on the list", () => {
    expect(isDocumentType("NIN_SLIP")).toBe(true);
    expect(isDocumentType("nin_slip")).toBe(false);
    expect(isDocumentType("BANK_STATEMENT")).toBe(false);
    expect(isDocumentType(null)).toBe(false);
    expect(isDocumentType(undefined)).toBe(false);
    expect(isDocumentType(42)).toBe(false);
  });
});

describe("PROCESSING is a real state, not a label", () => {
  it("sits between the decision and the change taking effect", () => {
    expect([...CHANGE_REQUEST_STATUSES]).toEqual([
      "PENDING",
      "PROCESSING",
      "APPROVED",
      "REJECTED",
      "WITHDRAWN",
    ]);
  });

  it("counts as in flight, so a second request is refused while one is verifying", () => {
    /*
     * The partial unique index uses the same notion. If PROCESSING were not in flight, a
     * customer could submit a second correction against a name that is already mid-change
     * and the two would race to arm different values.
     */
    expect([...IN_FLIGHT_STATUSES]).toEqual(["PENDING", "PROCESSING"]);
  });
});

describe("verifyNameCorrection — the gate between approval and effect", () => {
  const CHANGES = [
    { field: "lastName" as const, label: "Last name", from: "Adeyemo", to: "Adeyemi" },
  ];
  const LIVE = {
    firstName: "Ada",
    middleName: null,
    lastName: "Adeyemo",
    dateOfBirth: "1994-04-12",
    dateOfBirthSource: "SELF",
  };
  const HEALTHY = { current: LIVE, documentPresent: true, identityOnFile: true };

  it("passes when the evidence is there, the identity is verified and nothing moved", () => {
    expect(verifyNameCorrection(CHANGES, HEALTHY)).toEqual({ ok: true });
  });

  it("refuses when the supporting document can no longer be retrieved", () => {
    /*
     * A request approved on evidence that has since gone — a bucket lifecycle rule, a botched
     * migration, a failed upload — has nothing behind it, and the compliance record would
     * assert a reviewer saw something that cannot now be produced.
     */
    const outcome = verifyNameCorrection(CHANGES, { ...HEALTHY, documentPresent: false });
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.internalReason).toMatch(/could not be retrieved/i);
  });

  it("refuses when there is no verified identity to align the name to", () => {
    // We are asserting a VERIFIED name; without a BVN or NIN on file this is an unverified
    // customer editing their own name through a queue that implies verification.
    const outcome = verifyNameCorrection(CHANGES, { ...HEALTHY, identityOnFile: false });
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.internalReason).toMatch(/No BVN or NIN/i);
  });

  it("refuses a stale diff — the check the whole gate exists for", () => {
    /*
     * Submitted Monday, approved Thursday. `changes` stores the `from` value as it was on
     * Monday, deliberately, because deriving it live would silently rewrite what the reviewer
     * approved. So if the surname moved by another route in between, applying the stored diff
     * writes a name nobody reviewed.
     */
    const moved = { ...LIVE, lastName: "Something-Else" };
    const outcome = verifyNameCorrection(CHANGES, { ...HEALTHY, current: moved });

    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.internalReason).toMatch(/changed by another route/i);
    // The operator gets both values, because "it moved" without saying to what is not
    // actionable.
    expect(outcome.ok === false && outcome.internalReason).toContain("Adeyemo");
    expect(outcome.ok === false && outcome.internalReason).toContain("Something-Else");
  });

  it("tolerates whitespace differences rather than calling them a conflict", () => {
    // Compared with the same normalisation the diff was built with, so a double space or a
    // trailing space is not a false conflict that strands a legitimate request.
    const spaced = { ...LIVE, lastName: "  Adeyemo  " };
    expect(verifyNameCorrection(CHANGES, { ...HEALTHY, current: spaced })).toEqual({ ok: true });
  });

  it("refuses a date of birth that became BVN-sourced after submission", () => {
    /*
     * Refused at submission too, but state can move in between: a customer who verifies their
     * BVN after submitting would otherwise have the verified date replaced by the one they
     * typed beforehand, and every later provider call would stop matching.
     */
    const dobChange = [
      { field: "dateOfBirth" as const, label: "Date of birth", from: "1994-04-12", to: "1994-04-21" },
    ];
    const nowVerified = { ...LIVE, dateOfBirthSource: "BVN" };
    const outcome = verifyNameCorrection(dobChange, { ...HEALTHY, current: nowVerified });

    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.internalReason).toMatch(/provider-owned/i);
  });

  it("refuses a request whose stored changes could not be read", () => {
    const outcome = verifyNameCorrection([], HEALTHY);
    expect(outcome.ok).toBe(false);
  });

  it("clears a middle name without treating the absence as a conflict", () => {
    // A cleared middle name is a real request, and `null` vs `""` must not read as movement.
    const clearing = [
      { field: "middleName" as const, label: "Middle name", from: null, to: null },
    ];
    expect(verifyNameCorrection(clearing, HEALTHY)).toEqual({ ok: true });
  });
});

describe("what the customer is told, and what they are not", () => {
  it("the failure message names no cause, no partner and no code", () => {
    /*
     * The brief is explicit: nothing about partners, vendors, providers, banks or technical
     * codes reaches the client. The internal reasons differ — a missing document, a stale
     * diff, an unreadable identity record — and none is something the customer could act on
     * differently, so they all collapse to one sentence.
     */
    const forbidden = [
      "partner", "vendor", "third-party", "third party", "provider", "9psb", "swerv",
      "swerv", "flutterwave", "bank provider", "upstream", "error code", "s3", "bucket",
    ];
    const lowered = VERIFICATION_FAILED_CUSTOMER_MESSAGE.toLowerCase();
    for (const word of forbidden) {
      expect(lowered, `"${word}" must not appear in the customer message`).not.toContain(word);
    }
    // It does say the one thing they can act on.
    expect(lowered).toContain("bvn");
    expect(lowered).toContain("document");
  });

  it("the success message is past tense, which is why it is not sent at approval time", () => {
    /*
     * "has been successfully updated" is only true once the name is LIVE, and an approved
     * name is armed for an hour first (nameChangeSchedule.ts). So this constant is consumed
     * by the promoter's `notify` hook — documented there as "told after the name is live, so
     * the copy can be past tense truthfully" — and not by the approval handler.
     */
    expect(VERIFICATION_SUCCEEDED_CUSTOMER_MESSAGE).toMatch(/has been successfully updated/i);

    const app = codeOnly(read("app.ts"));
    expect(app).toContain("VERIFICATION_SUCCEEDED_CUSTOMER_MESSAGE");
    // Consumed inside the promoter's notify hook, not in the review route.
    const promoteAt = app.indexOf('scheduleCronJob("name-change-promote"');
    expect(promoteAt).toBeGreaterThan(-1);
    expect(app.indexOf("VERIFICATION_SUCCEEDED_CUSTOMER_MESSAGE")).toBeGreaterThan(promoteAt);
  });
});

describe("the approval route gates on verification before touching the profile", () => {
  const handler = ROUTES.slice(
    ROUTES.indexOf('app.post(\n    "/api/admin/profile-change-requests/:id/review"'),
    ROUTES.indexOf('app.post("/api/webhooks/swerv"'),
  );

  it("was located in the source", () => {
    expect(handler).not.toBe("");
  });

  it("claims the request into PROCESSING with a conditional UPDATE", () => {
    /*
     * Two reviewers opening the queue at once is the ordinary case, not the exotic one. A
     * read-then-write would let both pass; only one may claim the row, and the loser is told
     * it has just been picked up.
     */
    expect(handler).toContain('status: "PROCESSING"');
    expect(handler).toMatch(/eq\(profileChangeRequests\.status,\s*"PENDING"\)/);
    expect(handler).toContain("ALREADY_REVIEWED");
  });

  it("verifies BEFORE it writes anything to the users row", () => {
    // The ordering IS the feature: the customer's existing name must survive a failed
    // verification untouched.
    const verifyAt = handler.indexOf("verifyNameCorrection(");
    const usersWriteAt = handler.indexOf(".update(users)");
    expect(verifyAt).toBeGreaterThan(-1);
    expect(usersWriteAt).toBeGreaterThan(-1);
    expect(verifyAt).toBeLessThan(usersWriteAt);
  });

  it("checks the document is still retrievable at approval time", () => {
    expect(handler).toContain("StorageService.getDocument");
    expect(handler).toContain("documentPresent");
  });

  it("records the internal reason separately from what the customer is shown", () => {
    /*
     * Two columns, because one field cannot be both the operator's diagnosis and the
     * customer's message. This is what makes "never show a technical reason" structural.
     */
    expect(handler).toContain("internalFailureReason: verification.internalReason");
    expect(handler).toContain("reviewNote: VERIFICATION_FAILED_CUSTOMER_MESSAGE");
  });

  it("lands a failed verification on REJECTED, not on APPROVED or PROCESSING", () => {
    const failureAt = handler.indexOf("if (!verification.ok)");
    expect(failureAt).toBeGreaterThan(-1);
    const branch = handler.slice(failureAt, failureAt + 2500);
    expect(branch).toContain('status: "REJECTED"');
    expect(branch).not.toContain('status: "APPROVED"');
    // And it must not fall through into the apply path.
    expect(branch).toContain("return;");
  });

  it("answers the admin 200 on a verification failure, not a 4xx", () => {
    /*
     * The reviewer's action succeeded — they approved, and the platform then refused on its
     * own preconditions. A 4xx would tell them they had made a mistake and invite a retry of
     * something already recorded that will fail again identically.
     */
    const failureAt = handler.indexOf("if (!verification.ok)");
    const branch = handler.slice(failureAt, failureAt + 2500);
    expect(branch).toMatch(/res\.json\(\{[\s\S]{0,200}verified: false/);
  });
});



/* ────────────────────────────────────────────────────────────────────────────
 * The admin queue
 *
 * Nothing covered this handler before. The two things that can go wrong here are both
 * quiet: leaking the durable storage key of somebody's ID document, and filtering the
 * list so tightly that a stuck row becomes invisible while it still blocks the customer.
 * ──────────────────────────────────────────────────────────────────────────── */

describe("the admin queue", () => {
  const queue = ROUTES.slice(
    ROUTES.indexOf('app.get(\n    "/api/admin/profile-change-requests"'),
    ROUTES.indexOf('/api/admin/profile-change-requests/:id/review'),
  );

  it("was located, so the assertions below are not vacuous", () => {
    expect(queue.length).toBeGreaterThan(400);
  });

  it("is gated on the compliance role, not merely on being an admin", () => {
    expect(queue).toContain("isComplianceAdminMiddleware");
  });

  it("shows everything still in flight by default, not only PENDING", () => {
    /*
     * A request is claimed into PROCESSING before it is verified. If that verification
     * crashes, an `eq(status, "PENDING")` filter hides the row from every reviewer while
     * the one-in-flight index goes on refusing the customer a replacement.
     */
    expect(queue).toContain("inArray(profileChangeRequests.status, [...IN_FLIGHT_STATUSES])");
  });

  it("selects the document key, because it needs it to mint a link", () => {
    expect(queue).toContain("documentKey: profileChangeRequests.documentKey");
    expect(queue).toContain("documentType: profileChangeRequests.documentType");
  });

  it("never returns the storage key itself", () => {
    /*
     * The key is durable. A link built from it keeps working after the reviewer closes the
     * tab, leaves the team, or pastes it into a ticket — a standing disclosure of somebody's
     * identity document. It is destructured out of the row so it cannot escape by accident
     * through the `...rest` spread.
     */
    expect(queue).toContain("const { documentKey, ...rest } = row;");
    // The spread must be of the narrowed object, never the whole row.
    expect(queue).toContain("...rest,");
    expect(queue).not.toContain("...row,");
  });

  it("mints a short-lived token per listing instead", () => {
    expect(queue).toContain("generateDocToken(row.userId, documentKey)");
    expect(queue).toContain("/api/profile-change-requests/docs/");
  });

  it("reports no document as null rather than a dead link", () => {
    // Requests predating the requirement have none, and the reviewer needs to tell that
    // apart from a document that is missing.
    expect(queue).toMatch(/documentKey\s*\?[\s\S]{0,200}:\s*null/);
  });

  it("passes the internal failure reason to this surface only", () => {
    expect(queue).toContain("internalFailureReason: profileChangeRequests.internalFailureReason");
  });
});

describe("the change-request document route", () => {
  const doc = ROUTES.slice(
    ROUTES.indexOf('app.get("/api/profile-change-requests/docs/:token"'),
    ROUTES.indexOf('app.get("/api/kyc/docs/:token"'),
  );

  it("was located, so the assertions below are not vacuous", () => {
    expect(doc.length).toBeGreaterThan(400);
  });

  it("refuses a token that does not verify", () => {
    expect(doc).toContain("verifyDocToken(req.params.token)");
    expect(doc).toContain("Invalid or expired document token");
  });

  it("checks the document belongs to a request of that customer's", () => {
    /*
     * A valid signature proves we minted the token, not that it names this customer's
     * document. The lookup is what makes the ownership guarantee real rather than incidental.
     */
    expect(doc).toContain("eq(profileChangeRequests.userId, claim.userId)");
    expect(doc).toContain("eq(profileChangeRequests.documentKey, claim.docPath)");
    expect(doc).toContain("idor_attempt");
  });

  it("reads with the database value, never the key off the token", () => {
    expect(doc).toContain("StorageService.getDocument(owned.documentKey)");
    expect(doc).not.toContain("StorageService.getDocument(claim.docPath)");
  });

  it("distinguishes a storage outage from a missing document", () => {
    // A reviewer told "not found" declines a request whose proof was there all along.
    expect(doc).toContain("503");
    expect(doc).toContain("this is not a missing document");
    expect(doc).toContain("Document not found");
  });

  it("forbids caching an identity document", () => {
    expect(doc).toContain('"private, no-store"');
    expect(doc).toContain("nosniff");
  });

  it("does not resolve the claim against users.kycDocPath", () => {
    /*
     * Kept a separate route from the KYC one on purpose. If this handler resolved against
     * `users.kycDocPath` too, a token minted for one store could be redeemed against the
     * other. Two narrow lookups cannot be confused; one branching lookup eventually is.
     */
    expect(doc).not.toContain("users.kycDocPath");
  });
});
