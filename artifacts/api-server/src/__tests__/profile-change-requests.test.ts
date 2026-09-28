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
    const result = validateChangeRequest({
      requested: { nickname: "Ada" },
      current: CURRENT,
      reason: REASON,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("nickname");
  });

  it("refuses a request that also carries a forbidden field alongside a permitted one", () => {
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
    const result = validateChangeRequest({
      requested: { dateOfBirth: "1990-01-01" },
      current: { ...CURRENT, dateOfBirthSource: "BVN" },
      reason: REASON,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.field).toBe("dateOfBirth");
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
    expect(affectsProviderIdentity([{ field: "lastName", label: "l", from: "a", to: "b" }])).toBe(true);
    expect(affectsProviderIdentity([{ field: "firstName", label: "l", from: "a", to: "b" }])).toBe(true);
    expect(affectsProviderIdentity([{ field: "middleName", label: "l", from: "a", to: "b" }])).toBe(true);
    expect(affectsProviderIdentity([{ field: "dateOfBirth", label: "d", from: "a", to: "b" }])).toBe(false);
  });

  it("summarises a change with both values, for the audit entry and the email", () => {
    const summary = summariseChanges([
      { field: "lastName", label: "Last name", from: "Adeyemo", to: "Adeyemi" },
      { field: "middleName", label: "Middle name", from: "Ngozi", to: null },
    ]);
    expect(summary).toContain("Last name: Adeyemo → Adeyemi");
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
    expect(waitingDays(new Date("2026-09-11T12:00:00Z"), now)).toBe(0);
  });
  it("survives a missing or unparseable timestamp", () => {
    expect(waitingDays(null, now)).toBe(0);
    expect(waitingDays("not a date", now)).toBe(0);
  });
});

describe("the endpoints", () => {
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
    expect(handler).not.toContain("db\n          .update(users)");
    expect(handler).not.toContain("update(users)");
  });

  it("answers 409 on the one-pending constraint rather than 500", () => {
    const handler = submitHandler();
    expect(handler, "the submit route could not be located").not.toBe("");
    expect(handler).toContain('"23505"');
    expect(handler).toContain("REQUEST_ALREADY_PENDING");
  });

  it("requires a supporting document, and stores it before the row exists", () => {
    const handler = submitHandler();
    expect(handler, "the submit route could not be located").not.toBe("");

    expect(handler).toContain('{ name: "document", maxCount: 1 }');
    expect(handler).toContain('{ name: "authorisationLetter", maxCount: 1 }');
    expect(handler).not.toContain('kycUpload.single("document")');

    expect(handler).toContain("SUPPORTING_DOCUMENT_REQUIRED_CODE");
    expect(handler).toContain("AUTHORISATION_LETTER_REQUIRED_CODE");
    expect(handler).toContain("StorageService.putKycDocument");
    expect(handler).toContain("documentKey");
    expect(handler).toContain("documentType");
    expect(handler).toContain("authorisationLetterKey");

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
      expect(handler).toContain("isComplianceAdminMiddleware");
    });

    it("applies the STORED values, never values from the approving request", () => {
      expect(handler).toContain("approvedPatch(changes)");
      expect(handler).toContain("safeParseChanges(request.changes)");
      expect(handler).not.toMatch(/req\.body\?\.(firstName|lastName|middleName|dateOfBirth)/);
      expect(handler).not.toContain("req.body?.changes");
    });

    it("requires a reason to decline", () => {
      expect(handler).toContain('action === "REJECT" && !note');
    });

    it("refuses to decide an already-decided request", () => {
      expect(handler).toContain('request.status !== "PENDING"');
      expect(handler).toContain("ALREADY_REVIEWED");
    });

    it("refuses to approve a request whose changes could not be read", () => {
      expect(handler).toContain("UNREADABLE_REQUEST");
    });

    it("applies a name change, rather than arming it for an hour", () => {
      expect(handler).toContain("affectsProviderIdentity(changes)");
      expect(handler).toContain("applyNameChangeNow(");
      expect(handler).not.toContain("scheduleNamePatch(");
    });

    it("refuses to apply a name the partners have not confirmed", () => {
      /*
       * The gate is the RECORDED confirmation now, not the live call. The live enquiry still runs and
       * still corroborates — it can satisfy the bank step on its own — but it is no longer what decides,
       * because an outage at the instant somebody presses approve is not evidence about the bank.
       */
      expect(handler).toContain("PaymentService.getVirtualAccount(");
      expect(handler).toContain("checkProviderHoldsName(");
      expect(handler).toContain("PROVIDER_STEPS_INCOMPLETE");
      expect(handler).toContain("approvalReadiness(");
    });

    it("puts a request 9PSB have not actioned back on the queue, rather than rejecting it", () => {
      expect(handler).toMatch(/status:\s*"PENDING",\s*reviewedBy:\s*null/);
    });

    it("records which evidence the approval rested on, and has no free-text override", () => {
      /*
       * There used to be an `overrideProviderCheck` flag plus a note, which made "the bank confirmed and
       * our API call failed" indistinguishable from "nobody confirmed anything" — the difference was how
       * carefully somebody typed. A confirmation is now a record with an author, and the approval audit
       * says whether it rested on that record or on a live enquiry.
       */
      expect(handler).toContain("confirmationBasis");
      expect(handler).toContain('"PROFILE_CHANGE_PROVIDER_NOT_READY"');
      expect(handler).not.toContain("OVERRIDE_NEEDS_NOTE");
      expect(handler).not.toContain("PROFILE_CHANGE_PROVIDER_OVERRIDE");
      expect(handler).not.toContain("overrideProviderCheck");
    });

    it("derives the wallet name from the approved name rather than leaving it stale", () => {
      /*
       * An approval must land on the wallet automatically. It used to write the wallet name ONLY when
       * a live 9PSB name enquiry succeeded, so an approval made while that call was unavailable left
       * the account on the old name for good — the customer's profile read "Godson Chukwuemeka" while
       * Add money still read "PP / Base Fan", with nothing to bring it forward.
       *
       * Nothing is hand-written: the name is rebuilt by `walletAccountName`, the same formatter that
       * names a wallet when it is opened, so the two cannot drift. 9PSB's own string still wins when
       * the enquiry returned one, because their exact bytes beat our reconstruction of the same name.
       */
      expect(handler).toMatch(/confirmedWalletName = providerCheck\.heldName/);
      expect(handler).toMatch(/confirmedWalletName \?\? walletAccountName\(intendedName/);
      expect(handler).toContain("providerHeldName: walletNameToWrite");
    });

    it("still refuses to write a name no partner has confirmed", () => {
      // The protection the old "does not invent a name" rule existed for. Deriving the name is safe
      // BECAUSE approval cannot happen until the partners have confirmed their side — either a recorded
      // confirmation says so, or a live enquiry demonstrates it.
      expect(handler).toContain("PROVIDER_STEPS_INCOMPLETE");
      expect(handler).toContain("readiness.ready");
      expect(handler).toContain("confirmBankStepFromLiveEnquiry");
    });

    it("re-syncs the card issuer, and only after the name is written", () => {
      expect(handler).toContain("enqueueCardKycSync");
      expect(handler).toContain("profile_name_change_applied");
    });

    it("spends the one-time name-edit grant, so its card stops being offered", () => {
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
    expect(MIGRATION).toContain("CREATE TABLE IF NOT EXISTS profile_change_requests");
  });

  it("enforces one IN-FLIGHT request per customer in the database", () => {
    expect(MIGRATION).toContain("profile_change_requests_one_pending_idx");
    expect(MIGRATION).toContain("DROP INDEX IF EXISTS profile_change_requests_one_pending_idx");
    expect(MIGRATION).toMatch(
      /profile_change_requests_one_pending_idx[\s\S]{0,200}WHERE status IN \('PENDING', 'PROCESSING'\)/,
    );
    expect(MIGRATION.indexOf("DROP INDEX IF EXISTS profile_change_requests_one_pending_idx"))
      .toBeLessThan(MIGRATION.lastIndexOf("profile_change_requests_one_pending_idx"));
  });

  it("adds the supporting-document columns additively", () => {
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
    const outcome = verifyNameCorrection(CHANGES, { ...HEALTHY, documentPresent: false });
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.internalReason).toMatch(/could not be retrieved/i);
  });

  it("refuses when there is no verified identity to align the name to", () => {
    const outcome = verifyNameCorrection(CHANGES, { ...HEALTHY, identityOnFile: false });
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.internalReason).toMatch(/No BVN or NIN/i);
  });

  it("refuses a stale diff — the check the whole gate exists for", () => {
    const moved = { ...LIVE, lastName: "Something-Else" };
    const outcome = verifyNameCorrection(CHANGES, { ...HEALTHY, current: moved });

    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.internalReason).toMatch(/changed by another route/i);
    expect(outcome.ok === false && outcome.internalReason).toContain("Adeyemo");
    expect(outcome.ok === false && outcome.internalReason).toContain("Something-Else");
  });

  it("tolerates whitespace differences rather than calling them a conflict", () => {
    const spaced = { ...LIVE, lastName: "  Adeyemo  " };
    expect(verifyNameCorrection(CHANGES, { ...HEALTHY, current: spaced })).toEqual({ ok: true });
  });

  it("refuses a date of birth that became BVN-sourced after submission", () => {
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
    const clearing = [
      { field: "middleName" as const, label: "Middle name", from: null, to: null },
    ];
    expect(verifyNameCorrection(clearing, HEALTHY)).toEqual({ ok: true });
  });
});

describe("what the customer is told, and what they are not", () => {
  it("the failure message names no cause, no partner and no code", () => {
    const forbidden = [
      "partner", "vendor", "third-party", "third party", "provider", "9psb", "swerv",
      "swerv", "flutterwave", "bank provider", "upstream", "error code", "s3", "bucket",
    ];
    const lowered = VERIFICATION_FAILED_CUSTOMER_MESSAGE.toLowerCase();
    for (const word of forbidden) {
      expect(lowered, `"${word}" must not appear in the customer message`).not.toContain(word);
    }
    expect(lowered).toContain("bvn");
    expect(lowered).toContain("document");
  });

  it("the success message is past tense, which is why it is not sent at approval time", () => {
    expect(VERIFICATION_SUCCEEDED_CUSTOMER_MESSAGE).toMatch(/has been successfully updated/i);

    const app = codeOnly(read("app.ts"));
    expect(app).toContain("VERIFICATION_SUCCEEDED_CUSTOMER_MESSAGE");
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
    expect(handler).toContain('status: "PROCESSING"');
    expect(handler).toMatch(/eq\(profileChangeRequests\.status,\s*"PENDING"\)/);
    expect(handler).toContain("ALREADY_REVIEWED");
  });

  it("verifies BEFORE it writes anything to the users row", () => {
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
    expect(handler).toContain("internalFailureReason: verification.internalReason");
    expect(handler).toContain("reviewNote: VERIFICATION_FAILED_CUSTOMER_MESSAGE");
  });

  it("lands a failed verification on REJECTED, not on APPROVED or PROCESSING", () => {
    const failureAt = handler.indexOf("if (!verification.ok)");
    expect(failureAt).toBeGreaterThan(-1);
    const branch = handler.slice(failureAt, failureAt + 2500);
    expect(branch).toContain('status: "REJECTED"');
    expect(branch).not.toContain('status: "APPROVED"');
    expect(branch).toContain("return;");
  });

  it("answers the admin 200 on a verification failure, not a 4xx", () => {
    const failureAt = handler.indexOf("if (!verification.ok)");
    const branch = handler.slice(failureAt, failureAt + 2500);
    expect(branch).toMatch(/res\.json\(\{[\s\S]{0,200}verified: false/);
  });
});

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
    expect(queue).toContain("inArray(profileChangeRequests.status, [...IN_FLIGHT_STATUSES])");
  });

  it("selects the document key, because it needs it to mint a link", () => {
    expect(queue).toContain("documentKey: profileChangeRequests.documentKey");
    expect(queue).toContain("documentType: profileChangeRequests.documentType");
  });

  it("never returns the storage key itself", () => {
    expect(queue).toContain("const { documentKey, ...rest } = row;");
    expect(queue).toContain("...rest,");
    expect(queue).not.toContain("...row,");
  });

  it("mints a short-lived token per listing instead", () => {
    expect(queue).toContain("generateDocToken(row.userId, documentKey)");
    expect(queue).toContain("/api/profile-change-requests/docs/");
  });

  it("reports no document as null rather than a dead link", () => {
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
    expect(doc).toContain("eq(profileChangeRequests.userId, claim.userId)");
    expect(doc).toContain("eq(profileChangeRequests.documentKey, claim.docPath)");
    expect(doc).toContain("idor_attempt");
  });

  it("reads with the database value, never the key off the token", () => {
    expect(doc).toContain("StorageService.getDocument(owned.documentKey)");
    expect(doc).not.toContain("StorageService.getDocument(claim.docPath)");
  });

  it("distinguishes a storage outage from a missing document", () => {
    expect(doc).toContain("503");
    expect(doc).toContain("this is not a missing document");
    expect(doc).toContain("Document not found");
  });

  it("forbids caching an identity document", () => {
    expect(doc).toContain('"private, no-store"');
    expect(doc).toContain("nosniff");
  });

  it("does not resolve the claim against users.kycDocPath", () => {
    expect(doc).not.toContain("users.kycDocPath");
  });
});
