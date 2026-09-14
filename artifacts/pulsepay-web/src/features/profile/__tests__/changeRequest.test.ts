/**
 * The Personal details screen showed a field that does not exist, and no way to fix the ones
 * that do.
 *
 * ## Two defects on one screen
 *
 * **The ACCOUNT NO. row was always empty.** It read `user.accountNumber`. There is no such
 * field: `users` has no account-number column, and the number lives in `virtual_accounts`
 * behind `GET /api/virtual-account`. So it rendered an em dash for every customer, verified or
 * not. Mobile had already diagnosed this exact read — see `hooks/useAccountNumber.ts`, whose
 * docblock says "Neither field exists" — and this page was never migrated. It is removed rather
 * than re-pointed, because the account number has its own panel on My account with the copy
 * affordance that makes it useful.
 *
 * **There was no way to correct anything.** The only route to a name change was an
 * administrator setting `allowNameEdit`, after which the customer got one self-revoking edit.
 * Same two parties and the same decision in the wrong order: the customer, who is the only
 * person who knows what is wrong, had no way to say so, and the administrator was authorising
 * "a name change" in the abstract because nothing recorded what had been asked for.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

import {
  changedFields,
  draftFromCurrent,
  pendingRequest,
  pendingReviewNotice,
  requestFormData,
  requestPayload,
  statusPresentation,
  validateDocument,
  validateDraft,
  DOCUMENT_ACCEPT_ATTRIBUTE,
  DOCUMENT_ACCEPTED_EXTENSIONS,
  DOCUMENT_MAX_BYTES,
  DOCUMENT_TYPE_OPTIONS,
  NAME_PATTERN,
  REQUESTABLE_FIELDS,
  type ChangeRequestSummary,
} from "../changeRequestLogic";

function read(rel: string): string {
  return fs
    .readFileSync(path.join(__dirname, "..", "..", "..", rel), "utf8")
    .replace(/\r\n/g, "\n");
}

/** Comments stripped, so nothing passes against the prose describing the fix. */
function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const CURRENT = {
  firstName: "Adaeze",
  middleName: "Ngozi",
  lastName: "Adeyemo",
  dateOfBirth: "1995-04-12",
};
const REASON = "My surname is spelled wrongly, it should be Adeyemi.";

describe("the draft", () => {
  it("starts as exactly what the account holds", () => {
    const draft = draftFromCurrent(CURRENT);
    expect(draft.firstName).toBe("Adaeze");
    expect(draft.middleName).toBe("Ngozi");
    expect(draft.lastName).toBe("Adeyemo");
    expect(draft.dateOfBirth).toBe("1995-04-12");
    expect(draft.reason).toBe("");
  });

  it("renders a missing value as an empty field, not the string 'null'", () => {
    const draft = draftFromCurrent({ firstName: null, middleName: null, lastName: null, dateOfBirth: null });
    expect(Object.values(draft).every((v) => v === "")).toBe(true);
  });

  it("sends only what changed", () => {
    /*
     * The form is pre-filled, so posting all four fields would ask a reviewer to approve three
     * no-ops — and the server rejects a request whose every field already matches, which would
     * read to the customer as the form being broken.
     */
    const draft = { ...draftFromCurrent(CURRENT), lastName: "Adeyemi", reason: REASON };
    expect(requestPayload(draft, CURRENT).changes).toEqual({ lastName: "Adeyemi" });
  });

  it("normalises the same way the server does, so a whitespace edit is not a change", () => {
    const draft = { ...draftFromCurrent(CURRENT), lastName: "  Adeyemo  ", reason: REASON };
    expect(changedFields(draft, CURRENT)).toEqual([]);
  });

  it("treats clearing a middle name as a change", () => {
    const draft = { ...draftFromCurrent(CURRENT), middleName: "", reason: REASON };
    expect(changedFields(draft, CURRENT).map((c) => c.field)).toEqual(["middleName"]);
  });

  it("reports the before and after for the confirmation summary", () => {
    const draft = { ...draftFromCurrent(CURRENT), lastName: "Adeyemi", reason: REASON };
    expect(changedFields(draft, CURRENT)[0]).toEqual({
      field: "lastName",
      label: "Last name",
      from: "Adeyemo",
      to: "Adeyemi",
    });
  });
});

describe("draft validation", () => {
  it("refuses a draft with nothing changed", () => {
    expect(validateDraft(draftFromCurrent(CURRENT), CURRENT)).not.toBeNull();
  });

  it("refuses a missing or too-short reason", () => {
    const draft = { ...draftFromCurrent(CURRENT), lastName: "Adeyemi" };
    expect(validateDraft({ ...draft, reason: "" }, CURRENT)?.field).toBe("reason");
    expect(validateDraft({ ...draft, reason: "fix" }, CURRENT)?.field).toBe("reason");
  });

  it("accepts a complete draft", () => {
    const draft = { ...draftFromCurrent(CURRENT), lastName: "Adeyemi", reason: REASON };
    expect(validateDraft(draft, CURRENT)).toBeNull();
  });

  it("refuses an emptied first or last name but allows an emptied middle name", () => {
    const base = { ...draftFromCurrent(CURRENT), reason: REASON };
    expect(validateDraft({ ...base, firstName: "" }, CURRENT)?.field).toBe("firstName");
    expect(validateDraft({ ...base, lastName: "" }, CURRENT)?.field).toBe("lastName");
    expect(validateDraft({ ...base, middleName: "" }, CURRENT)).toBeNull();
  });

  it("accepts Nigerian names and refuses digits and markup", () => {
    const base = { ...draftFromCurrent(CURRENT), reason: REASON };
    for (const name of ["Ọláwálé", "N'guessan", "Ade-Bello"]) {
      expect(validateDraft({ ...base, firstName: name }, CURRENT), name).toBeNull();
    }
    for (const name of ["Ada2", "<script>", "Ada_Chi"]) {
      expect(validateDraft({ ...base, firstName: name }, CURRENT), name).not.toBeNull();
    }
  });

  it("uses the same name pattern as the server", () => {
    /*
     * Asserted directly against the server module's source, because the client's copy exists
     * only to avoid a round trip — if the two diverge, the client either rejects something the
     * server would accept (a name nobody can enter) or accepts something it will not.
     */
    const server = read("../../api-server/src/profileChangeRequests.ts");
    const match = /const NAME_PATTERN = (\/.*\/u);/.exec(server);
    expect(match, "NAME_PATTERN not found in the server module").not.toBeNull();
    expect(match![1]).toBe(NAME_PATTERN.toString());
  });

  it("mirrors the server's requestable field list", () => {
    const server = read("../../api-server/src/profileChangeRequests.ts");
    const block = server.slice(
      server.indexOf("export const REQUESTABLE_FIELDS"),
      server.indexOf("] as const;", server.indexOf("export const REQUESTABLE_FIELDS")),
    );
    for (const field of REQUESTABLE_FIELDS) {
      expect(block, `${field} must be requestable server-side too`).toContain(`"${field}"`);
    }
  });

  it("does NOT decide whether the date of birth is editable", () => {
    /*
     * That depends on `dateOfBirthSource`, a fact about the account rather than the input, and
     * the server refuses it with a message naming the real remedy — correct it with your bank.
     * Two places deciding when somebody may change their own birthday would eventually
     * disagree, and the client's copy is the one that would be stale.
     */
    const logic = codeOnly(read("features/profile/changeRequestLogic.ts"));
    expect(logic).not.toContain("dateOfBirthSource");
    expect(logic).not.toContain("BVN");
  });

  it("returns one problem at a time", () => {
    // A wall of red on a form somebody is still filling in is worse than one clear thing.
    const draft = { ...draftFromCurrent(CURRENT), firstName: "Ada2", lastName: "", reason: "x" };
    const problem = validateDraft(draft, CURRENT);
    expect(problem).not.toBeNull();
    expect(typeof problem!.message).toBe("string");
  });
});

describe("status presentation", () => {
  it("never claims a pending request has taken effect", () => {
    const pending = statusPresentation("PENDING");
    expect(pending.tone).toBe("pending");
    expect(pending.detail).toContain("Nothing has changed");
  });

  it("says plainly that a decline changed nothing", () => {
    expect(statusPresentation("REJECTED").detail).toContain("Nothing on your account was changed");
  });

  it("treats a withdrawal as neutral, not as a failure", () => {
    // The customer did it themselves; colouring their own action red is telling them off.
    expect(statusPresentation("WITHDRAWN").tone).toBe("neutral");
  });

  it("never reports success for a status it does not recognise", () => {
    const unknown = statusPresentation("ESCALATED_TO_LEGAL");
    expect(unknown.tone).toBe("neutral");
    expect(unknown.tone).not.toBe("approved");
  });

  it("finds the one request in flight", () => {
    const requests = [
      { id: 3, status: "REJECTED" },
      { id: 2, status: "PENDING" },
      { id: 1, status: "APPROVED" },
    ] as ChangeRequestSummary[];
    expect(pendingRequest(requests)?.id).toBe(2);
    expect(pendingRequest([])).toBeNull();
    expect(pendingRequest(undefined)).toBeNull();
  });
});

describe("the screen", () => {
  const profile = codeOnly(read("pages/Profile.tsx"));

  it("no longer reads the account-number field that does not exist", () => {
    expect(profile).not.toContain("accountNumber");
  });

  it("shows the details the customer actually gave us", () => {
    // Every one of these was already on the /api/auth/user response and simply not rendered.
    expect(profile).toContain('label="Gender"');
    expect(profile).toContain('label="Address"');
    expect(profile).toContain('label="Identity"');
  });

  it("shows the identity document on file, never the number", () => {
    // bvnOnFile/ninOnFile are the presence booleans toSafeUser derives; the encrypted values
    // are on the secret denylist and must never reach a screen.
    expect(profile).toContain("bvnOnFile");
    expect(profile).toContain("ninOnFile");
    expect(profile).not.toContain("bvnEncrypted");
    expect(profile).not.toMatch(/\bbvn\b\s*\?/);
  });

  it("ties the phone tick to the actual verification flag", () => {
    /*
     * It was unconditional `verified`, so a number changed five minutes ago through
     * PATCH /api/auth/profile — which explicitly clears `phoneVerified` because the new number
     * is unproven — still showed a green check.
     */
    expect(profile).toContain("verified={!!(user as any)?.phoneVerified}");
  });

  it("keeps Personal details read-only, with no route into the correction flow", () => {
    /*
     * The reverse of what this used to assert, and the reversal was a decision.
     *
     * A "Something wrong here?" row used to sit at the bottom of this page, defended on the
     * grounds that somebody opening Personal details BECAUSE their name is wrong should be able
     * to report it from the page showing the problem.
     *
     * That lost. Personal details is where a customer READS their details; a second route into a
     * three-day review process made the page read as a place to edit them, and the request now
     * has one home under Services with the other requests. That the form is still reachable is
     * asserted against the navigation model, not against this page.
     */
    expect(profile).not.toContain("link-request-correction");
    expect(profile).not.toContain('href="/name-change"');
  });

  it("no longer carries the form itself, so there is one place a correction is requested", () => {
    /*
     * Two hosts for a flow that uploads an identity document and writes a review request is the drift
     * this move exists to prevent — and the copy nobody is looking at is the one that keeps a stale
     * validation rule.
     */
    expect(profile).not.toContain("<ChangeRequestCard");
    expect(profile).not.toContain("{allowNameEdit && (");
  });
});

describe("the name change page", () => {
  const page = codeOnly(read("pages/NameChange.tsx"));

  it("offers the request flow to everybody, not only when allowNameEdit is set", () => {
    // The card must not be inside the allowNameEdit branch, which is the old inverted flow.
    const cardAt = page.indexOf("<ChangeRequestCard");
    const gateAt = page.indexOf("{allowNameEdit && (");
    expect(cardAt).toBeGreaterThan(-1);
    expect(gateAt).toBeGreaterThan(-1);
    expect(cardAt).toBeLessThan(gateAt);
  });

  it("keeps the admin-granted one-time edit as the exception", () => {
    // Still honoured — it is the support escape hatch for what this flow cannot express.
    expect(page).toContain("allowNameEdit");
  });

  it("is reachable from Services, not only by typing the URL", () => {
    /*
     * The whole point of the move. A page with no entry point is worse than a buried card, and this
     * repository has shipped that exact fault before — the broadband vending path went out with no way
     * in at all.
     */
    const nav = codeOnly(read("lib/navigation.ts"));
    const services = nav.slice(nav.indexOf("SERVICE_GROUPS"), nav.indexOf("ACCOUNT_GROUPS"));
    expect(services).toContain('href: "/name-change"');
    expect(nav).toContain('"/name-change": "Name and date of birth"');
  });

  it("is registered as a route", () => {
    const app = codeOnly(read("CustomerApp.tsx"));
    expect(app).toContain('path="/name-change"');
    expect(app).toContain("NameChange");
  });
});

describe("the admin queue", () => {
  const queue = codeOnly(read("components/admin/ProfileChangeQueue.tsx"));

  it("shows the exact before and after, so a specific value is approved", () => {
    expect(queue).toContain("c.from");
    expect(queue).toContain("c.to");
  });

  it("shows the customer's stated reason", () => {
    expect(queue).toContain("request.reason");
  });

  it("blocks a decline with no note before the round trip", () => {
    expect(queue).toContain('action === "REJECT" && !note');
  });

  it("flags a BVN-verified customer, whose name the providers already hold", () => {
    expect(queue).toContain("request.identityVerified");
  });

  it("shows how long each request has waited", () => {
    expect(queue).toContain("request.waitingDays");
  });
});


/* ────────────────────────────────────────────────────────────────────────────
 * The supporting document
 *
 * A reviewer was being asked to change the name on a bank account with nothing to go on
 * but the customer's own sentence in `reason`. The document is now mandatory, and these
 * assertions cover the two ways that can go wrong on the client: accepting a file the
 * server will reject (a wasted upload on mobile data), and letting the form be submitted
 * without one (a request the server now refuses outright).
 * ──────────────────────────────────────────────────────────────────────────── */

const A_VALID_FILE = { name: "nin-slip.jpg", size: 900_000 };

describe("the attached document", () => {
  it("is required — no file is a blocking problem, not a warning", () => {
    const problem = validateDocument(null, "NIN_SLIP");
    expect(problem).not.toBeNull();
    // Names the documents that are acceptable, so the message is actionable on its own.
    expect(problem!.message).toMatch(/NIN|voter|passport|affidavit/i);
  });

  it("accepts a well-formed attachment", () => {
    expect(validateDocument(A_VALID_FILE, "NIN_SLIP")).toBeNull();
  });

  it.each([".png", ".jpg", ".jpeg", ".pdf"])("accepts %s", (ext) => {
    expect(validateDocument({ name: `proof${ext}`, size: 1000 }, "PASSPORT")).toBeNull();
  });

  it("ignores the case of the extension, as the server's filter does", () => {
    // Phone cameras produce IMG_0001.JPG. Rejecting that would be a bug only some
    // customers ever hit, which is the worst kind.
    expect(validateDocument({ name: "IMG_0001.JPG", size: 1000 }, "NIN_SLIP")).toBeNull();
    expect(validateDocument({ name: "SCAN.PDF", size: 1000 }, "NIN_SLIP")).toBeNull();
  });

  it.each(["affidavit.docx", "proof.heic", "shell.exe", "archive.zip"])(
    "refuses %s before the upload starts",
    (name) => {
      const problem = validateDocument({ name, size: 1000 }, "NIN_SLIP");
      expect(problem).not.toBeNull();
      expect(problem!.message).toMatch(/PNG, JPG or PDF/);
    },
  );

  it("refuses a file with no extension at all", () => {
    expect(validateDocument({ name: "scan", size: 1000 }, "NIN_SLIP")).not.toBeNull();
  });

  it("refuses a file over 5 MB, so the customer is not told after the upload", () => {
    /*
     * Absolute byte counts, not `DOCUMENT_MAX_BYTES ± 1`. Expressing the sizes in terms of
     * the constant makes the test move with it, so raising the ceiling to 12 MB would keep
     * this green while the server still refused at 5 — which is exactly the drift the test
     * is here to catch. A 6 MB photo is a realistic phone camera output.
     */
    const problem = validateDocument({ name: "photo.jpg", size: 6 * 1024 * 1024 }, "NIN_SLIP");
    expect(problem).not.toBeNull();
    expect(problem!.message).toMatch(/5 MB/);
  });

  it("allows a file of exactly the limit", () => {
    // The server's multer limit rejects ABOVE 5 MB, so refusing exactly 5 MB here would
    // reject a file the server would have taken.
    expect(validateDocument({ name: "photo.jpg", size: 5 * 1024 * 1024 }, "NIN_SLIP")).toBeNull();
    expect(validateDocument({ name: "photo.jpg", size: 5 * 1024 * 1024 - 1 }, "NIN_SLIP")).toBeNull();
  });

  it("refuses a document type the server does not know", () => {
    const problem = validateDocument(A_VALID_FILE, "SELFIE_WITH_ID");
    expect(problem).not.toBeNull();
  });

  it("reports the missing file before quibbling about the type", () => {
    // Both are wrong here. The file is the thing the customer has to go and fetch, so it
    // is the one worth naming first.
    const problem = validateDocument(null, "NOT_A_REAL_TYPE");
    expect(problem!.message).toMatch(/NIN|voter|passport|affidavit/i);
  });
});

describe("the document contract against the server", () => {
  const server = read("../../api-server/src/profileChangeRequests.ts");
  const kyc = read("../../api-server/src/kyc.ts");

  it("offers exactly the document types the server accepts", () => {
    // Parsed out of the server's own DOCUMENT_TYPES literal, so adding a type there
    // without adding it here fails rather than silently narrowing the picker.
    const literal = server.slice(
      server.indexOf("export const DOCUMENT_TYPES = ["),
      server.indexOf("] as const;", server.indexOf("export const DOCUMENT_TYPES = [")),
    );
    const serverTypes = [...literal.matchAll(/"([A-Z_]+)"/g)].map((m) => m[1]).sort();
    expect(serverTypes.length).toBeGreaterThan(0);
    expect(DOCUMENT_TYPE_OPTIONS.map((o) => o.value).sort()).toEqual(serverTypes);
  });

  it("labels each type the same way the server does, so the review reads the same", () => {
    for (const option of DOCUMENT_TYPE_OPTIONS) {
      expect(server).toContain(`${option.value}: "${option.label}"`);
    }
  });

  it("never offers an extension the server's filter would reject", () => {
    /*
     * A subset, not an equality. The server also takes `.webp`; the picker deliberately
     * does not advertise it, because the copy promises "PNG, JPG, PDF". Being narrower
     * than the server is safe — being wider means a customer uploads and is then refused.
     */
    const allowed = kyc.slice(kyc.indexOf("const allowed = ["));
    const serverExtensions = [...allowed.slice(0, allowed.indexOf("]")).matchAll(/"(\.\w+)"/g)].map(
      (m) => m[1],
    );
    expect(serverExtensions).toContain(".pdf");
    for (const ext of DOCUMENT_ACCEPTED_EXTENSIONS) {
      expect(serverExtensions).toContain(ext);
    }
  });

  it("uses the same 5 MB ceiling the server enforces", () => {
    expect(kyc).toContain("fileSize: 5 * 1024 * 1024");
    expect(DOCUMENT_MAX_BYTES).toBe(5 * 1024 * 1024);
  });

  it("derives the accept attribute from the validated list, so the two cannot disagree", () => {
    for (const ext of DOCUMENT_ACCEPTED_EXTENSIONS) {
      expect(DOCUMENT_ACCEPT_ATTRIBUTE).toContain(ext);
    }
  });
});

describe("the multipart body", () => {
  const draft = {
    ...draftFromCurrent(CURRENT),
    lastName: "Adeyemi",
    reason: "  My surname   is spelled wrongly.  ",
  };
  const file = new File(["x"], "nin.jpg", { type: "image/jpeg" });

  it("sends only the fields that actually changed", () => {
    const form = requestFormData(draft, CURRENT, file, "NIN_SLIP");
    expect(JSON.parse(String(form.get("changes")))).toEqual({ lastName: "Adeyemi" });
  });

  it("sends changes as a JSON string, because multipart fields are strings", () => {
    const form = requestFormData(draft, CURRENT, file, "NIN_SLIP");
    expect(typeof form.get("changes")).toBe("string");
  });

  it("normalises the reason the same way the server will", () => {
    expect(form_reason()).toBe("My surname is spelled wrongly.");
    function form_reason() {
      return requestFormData(draft, CURRENT, file, "NIN_SLIP").get("reason");
    }
  });

  it("names the file field `document`, matching kycUpload.single on the server", () => {
    const form = requestFormData(draft, CURRENT, file, "NIN_SLIP");
    expect(form.get("document")).toBeInstanceOf(File);
    const routes = read("../../api-server/src/routes/routes.ts");
    expect(routes).toContain('kycUpload.single("document")');
  });

  it("carries the document type", () => {
    const form = requestFormData(draft, CURRENT, file, "COURT_AFFIDAVIT");
    expect(form.get("documentType")).toBe("COURT_AFFIDAVIT");
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * PROCESSING — approved, but nothing written yet
 * ──────────────────────────────────────────────────────────────────────────── */

describe("a request being processed", () => {
  const processing: ChangeRequestSummary = {
    id: 7,
    status: "PROCESSING",
    reason: "Surname misspelled",
    reviewNote: null,
    reviewedAt: null,
    createdAt: "2026-03-03T09:00:00.000Z",
    changes: [{ field: "lastName", label: "Last name", from: "Adeyemo", to: "Adeyemi" }],
  };

  it("still counts as in flight, so the form stays locked", () => {
    /*
     * If this only matched PENDING the card would flip back to the editable form the
     * instant a reviewer approved, inviting a second correction against a name that is
     * already mid-change — and the server's one-in-flight index would refuse it.
     */
    expect(pendingRequest([processing])?.id).toBe(7);
  });

  it("is never presented as approved, because nothing has been written yet", () => {
    const presentation = statusPresentation("PROCESSING");
    expect(presentation.label).not.toMatch(/approved/i);
    expect(presentation.tone).toBe("pending");
    expect(presentation.detail).toMatch(/nothing has changed/i);
  });

  it("matches the in-flight statuses the server's index covers", () => {
    const server = read("../../api-server/src/profileChangeRequests.ts");
    expect(server).toContain("PROCESSING");
    expect(server).toContain("IN_FLIGHT_STATUSES");
  });
});

describe("the notice on a request in flight", () => {
  const base = { status: "PENDING", createdAt: "2026-03-03T09:00:00.000Z" };

  it("says when it was submitted and that compliance has it", () => {
    const notice = pendingReviewNotice(base);
    expect(notice).toContain("Your request was submitted on");
    expect(notice).toContain("under review by our compliance team");
    expect(notice).toContain("2026");
  });

  it("stops claiming it is awaiting review once it has been approved", () => {
    const notice = pendingReviewNotice({ ...base, status: "PROCESSING" });
    expect(notice).not.toMatch(/under review/i);
    expect(notice).toMatch(/approved/i);
  });

  it("drops the date rather than printing 'Invalid Date'", () => {
    for (const createdAt of ["", "not-a-date"]) {
      const notice = pendingReviewNotice({ status: "PENDING", createdAt });
      expect(notice).not.toMatch(/invalid date/i);
      expect(notice).toContain("under review by our compliance team");
    }
  });

  it("never names a partner, vendor or third party", () => {
    // The customer-facing rule for this whole feature: our own compliance team owns the
    // outcome, whatever machinery sits behind it.
    for (const status of ["PENDING", "PROCESSING"]) {
      const notice = pendingReviewNotice({ ...base, status });
      expect(notice).not.toMatch(/partner|vendor|third[- ]party|provider|bank provider/i);
    }
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * The card itself
 * ──────────────────────────────────────────────────────────────────────────── */

describe("the correction form on screen", () => {
  const raw = read("features/profile/ChangeRequestCard.tsx");
  const card = codeOnly(raw);

  it("titles the upload exactly as the compliance copy requires", () => {
    expect(raw).toContain("Proof of Name Correction / Legal ID");
    expect(raw).toContain(
      "Upload a photo of your NIN slip, Voter's Card, Passport, or Court Affidavit.",
    );
  });

  it("states the accepted formats and the size ceiling", () => {
    expect(raw).toContain("PNG, JPG, PDF (Max 5MB)");
  });

  it("warns, under the last name, that the spelling must match BVN/NIN", () => {
    expect(raw).toContain("Ensure spelling matches your BVN/NIN records exactly to avoid rejection.");
    // Under the surname field specifically — that is the field it is about.
    expect(card.indexOf("input-change-last-name")).toBeLessThan(card.indexOf("bvn-match-note"));
  });

  it("calls the button Submit Correction Request", () => {
    expect(raw).toContain("Submit Correction Request");
  });

  it("restricts the file picker to the derived accept list", () => {
    expect(card).toContain("accept={DOCUMENT_ACCEPT_ATTRIBUTE}");
  });

  it("blocks submission while the document is missing or wrong", () => {
    // `firstProblem` folds validateDocument into the field validation, and the button is
    // disabled on it — so a request with no attachment cannot leave the client.
    expect(card).toContain("validateDocument(documentFile, documentType)");
    expect(card).toContain("disabled={submit.isPending || !!firstProblem}");
  });

  it("posts multipart, since a JSON helper cannot carry a file", () => {
    expect(card).toContain("requestFormData(");
    expect(card).toContain('credentials: "include"');
    // The JSON helper must not be what sends this request.
    const submitBody = card.slice(card.indexOf("const submit = useMutation"), card.indexOf("const withdraw"));
    expect(submitBody.length).toBeGreaterThan(0);
    expect(submitBody).not.toContain("apiRequest(");
  });

  it("clears the attachment after a submit, so it is not silently reused", () => {
    const onSuccess = card.slice(card.indexOf("const submit = useMutation"), card.indexOf("const withdraw"));
    expect(onSuccess).toContain("setDocumentFile(null)");
  });

  it("does not offer the editable fields while a request is in flight", () => {
    /*
     * The pending branch returns before the form, which is stronger than disabling the
     * inputs: there is no code path that renders them. Asserted structurally so that
     * moving the form above the guard fails here.
     */
    const guard = card.indexOf("if (pending) {");
    const firstInput = card.indexOf("input-change-first-name");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(firstInput);
    expect(card.slice(guard, firstInput)).toContain("return (");
  });

  it("shows the submitted date and the review state on the locked card", () => {
    expect(card).toContain("pendingReviewNotice(pending)");
  });
});



/* ────────────────────────────────────────────────────────────────────────────
 * The reviewer's side of the document gate
 * ──────────────────────────────────────────────────────────────────────────── */

describe("the admin queue and the verification outcome", () => {
  const raw = read("components/admin/ProfileChangeQueue.tsx");
  const queue = codeOnly(raw);

  it("does not report a failed verification as a success", () => {
    /*
     * ## The bug this exists to catch
     *
     * An approval that fails verification comes back HTTP 200 with `verified: false` — the
     * reviewer's action DID succeed, the platform then declined the request itself. Because
     * the component only branched on `nameChangeEffectiveAt`, that response fell through to
     * "Change applied", so a reviewer was told a name had been changed when the request had
     * just been REJECTED and the customer's name was untouched.
     */
    expect(queue).toContain('_result?.verified === false');
    const branch = queue.slice(
      queue.indexOf('_result?.verified === false'),
      queue.indexOf('input.action !== "APPROVE"'),
    );
    expect(branch.length).toBeGreaterThan(0);
    expect(branch).toMatch(/not applied|unchanged/i);
    expect(branch).toContain('variant: "destructive"');
    // And it must not fall through to the success toast.
    expect(branch).toContain("return;");
  });

  it("checks `verified` before any success branch, not after", () => {
    /*
     * The ordering is the whole control. A `verified: false` response carries no `walletName`
     * either, so a success branch evaluated first would fall through to "Change applied" for a
     * request that had just been REJECTED.
     *
     * This used to be stated against `nameChangeEffectiveAt`, which no longer exists: a reviewed
     * name change is applied at once now, because the bank has already amended the account by the
     * time it is approved.
     */
    const verified = queue.indexOf("_result?.verified === false");
    const wallet = queue.indexOf("_result?.walletName");
    expect(verified).toBeGreaterThan(-1);
    expect(wallet).toBeGreaterThan(-1);
    expect(verified).toBeLessThan(wallet);
  });

  it("does not promise the customer's name changes on a timer", () => {
    /*
     * Reversed deliberately. The queue used to toast "Name change scheduled — takes effect at
     * 4:32". That copy described a delay that existed to stop what a payer sees changing
     * underneath them — but a payer sees the BANK's value, and by the time a request is approved
     * the bank has already changed it. The delay only widened the window in which we contradicted
     * them.
     */
    expect(queue).not.toContain("nameChangeEffectiveAt");
    expect(queue).not.toContain("describeNameChangeTime");
  });

  it("shows the reviewer the name the bank answers with, read live", () => {
    /*
     * The decisive fact on the screen and the one that cannot be inferred from anything else on
     * it: our own stored account name is a copy, and the copy going stale is the bug this exists
     * to prevent.
     */
    expect(queue).toContain("packet.providerName");
    expect(queue).toContain("providerName.confirmed");
    expect(raw).toMatch(/has NOT made the amendment yet/);
  });

  it("offers the override only after the check has actually refused", () => {
    /*
     * An override is only ever the answer to a specific refusal, so it is rendered from the
     * blocked state rather than sitting next to Approve permanently. A control that is always
     * available stops reading as exceptional.
     */
    expect(queue).toContain("PROVIDER_NAME_NOT_UPDATED");
    expect(queue).toContain("blocked[request.id]");
    const override = queue.slice(queue.indexOf("blocked[request.id] && ("));
    expect(override).toContain('decide(request, "APPROVE", true)');
  });

  it("requires a note before overriding, client-side as well", () => {
    expect(queue).toContain("overrideProviderCheck && !note");
  });

  it("says plainly that an override cannot change what payers see", () => {
    expect(raw).toMatch(/cannot change what the bank\s+answers/);
  });

  it("only offers the re-check on a request that is already decided", () => {
    /*
     * While a request is in flight, approving re-reads the name live and the check passes on its
     * own. A second button there would be a different route to the same effect.
     */
    expect(queue).toContain("button-refresh-wallet-name");
    expect(queue).toContain('request.status !== "PENDING" && request.status !== "PROCESSING"');
  });

  it("can reach decided requests at all, which is what makes a stale name fixable", () => {
    // A request approved before the check existed has no in-flight row left to re-approve.
    expect(queue).toContain("statusFilter");
    expect(queue).toContain("/api/admin/profile-change-requests?status=");
  });

  it("hides the decision buttons on a request that is already decided", () => {
    // The server answers 409 ALREADY_REVIEWED, so the buttons could only ever produce an error.
    expect(queue).toContain('request.status === "PENDING" || request.status === "PROCESSING"');
  });

  it("links to the proof through the tokenised path the server minted", () => {
    expect(queue).toContain("request.documentUrl");
    expect(queue).toContain("target=\"_blank\"");
    // It must not try to build a path from a storage key — the server does not send one.
    expect(queue).not.toContain("documentKey");
  });

  it("says so plainly when a request has no document", () => {
    // A reviewer needs to tell "no proof was required" apart from "the proof is missing";
    // only one of those is a reason to decline.
    expect(raw).toContain("predates the requirement");
  });

  it("shows what kind of document was attached", () => {
    expect(queue).toContain("request.documentType");
  });

  it("marks a row that is mid-verification and disables acting on it", () => {
    /*
     * The review handler claims the row conditionally and returns 409 ALREADY_REVIEWED for
     * anything no longer PENDING, so a live button here offers an action whose only possible
     * outcome is an error.
     */
    expect(queue).toContain('request.status === "PROCESSING"');
    expect(queue).toContain('disabled={busyId === request.id || request.status === "PROCESSING"}');
  });

  it("labels the internal reason as internal where it does show it", () => {
    expect(queue).toContain("request.internalFailureReason");
    expect(raw).toMatch(/not shown to the customer/i);
  });
});

describe("the internal failure reason stays internal", () => {
  /*
   * The reason a verification failed is a diagnostic — it can name a stale diff, a missing
   * document, a mismatch against the identity record. The customer gets
   * VERIFICATION_FAILED_CUSTOMER_MESSAGE instead, and the server asserts that sentence
   * carries no vendor names or codes. This is the client half of the same rule: the field
   * must not appear in anything a customer renders.
   */
  const CUSTOMER_FACING = [
    "features/profile/ChangeRequestCard.tsx",
    "features/profile/changeRequestLogic.ts",
    "pages/Profile.tsx",
  ];

  it.each(CUSTOMER_FACING)("%s never reads internalFailureReason", (file) => {
    const source = read(file);
    expect(source.length).toBeGreaterThan(0);
    expect(source).not.toContain("internalFailureReason");
    expect(source).not.toContain("internalReason");
  });

  it("is only ever read by the admin console", () => {
    // A sweep, so a new customer-facing screen cannot quietly start rendering it.
    const SRC = path.join(__dirname, "..", "..", "..");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "__tests__" || entry.name === "node_modules") continue;
          walk(full);
        } else if (/\.(ts|tsx)$/.test(entry.name)) {
          const text = fs.readFileSync(full, "utf8");
          if (text.includes("internalFailureReason") || text.includes("internalReason")) {
            offenders.push(path.relative(SRC, full).replace(/\\/g, "/"));
          }
        }
      }
    };
    walk(SRC);

    // Non-empty, or the sweep is not actually looking at anything.
    expect(offenders.length).toBeGreaterThan(0);
    for (const file of offenders) {
      expect(file, `${file} renders an internal diagnostic`).toMatch(/^components\/admin\//);
    }
  });
});
