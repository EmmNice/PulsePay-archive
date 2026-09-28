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
    const logic = codeOnly(read("features/profile/changeRequestLogic.ts"));
    expect(logic).not.toContain("dateOfBirthSource");
    expect(logic).not.toContain("BVN");
  });

  it("returns one problem at a time", () => {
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
    expect(profile).toContain('label="Gender"');
    expect(profile).toContain('label="Address"');
    expect(profile).toContain('label="Identity"');
  });

  it("shows the identity document on file, never the number", () => {
    expect(profile).toContain("bvnOnFile");
    expect(profile).toContain("ninOnFile");
    expect(profile).not.toContain("bvnEncrypted");
    expect(profile).not.toMatch(/\bbvn\b\s*\?/);
  });

  it("ties the phone tick to the actual verification flag", () => {
    expect(profile).toContain("verified={!!(user as any)?.phoneVerified}");
  });

  it("keeps Personal details read-only, with no route into the correction flow", () => {
    expect(profile).not.toContain("link-request-correction");
    expect(profile).not.toContain('href="/name-change"');
  });

  it("no longer carries the form itself, so there is one place a correction is requested", () => {
    expect(profile).not.toContain("<ChangeRequestCard");
    expect(profile).not.toContain("{allowNameEdit && (");
  });
});

describe("the name change page", () => {
  const page = codeOnly(read("pages/NameChange.tsx"));

  it("offers the request flow to everybody, not only when allowNameEdit is set", () => {
    const cardAt = page.indexOf("<ChangeRequestCard");
    const gateAt = page.indexOf("{allowNameEdit && (");
    expect(cardAt).toBeGreaterThan(-1);
    expect(gateAt).toBeGreaterThan(-1);
    expect(cardAt).toBeLessThan(gateAt);
  });

  it("keeps the admin-granted one-time edit as the exception", () => {
    expect(page).toContain("allowNameEdit");
  });

  it("is reachable from Services, not only by typing the URL", () => {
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

const A_VALID_FILE = { name: "nin-slip.jpg", size: 900_000 };

describe("the attached document", () => {
  it("is required — no file is a blocking problem, not a warning", () => {
    const problem = validateDocument(null, "NIN_SLIP");
    expect(problem).not.toBeNull();
    expect(problem!.message).toMatch(/NIN|voter|passport|affidavit/i);
  });

  it("accepts a well-formed attachment", () => {
    expect(validateDocument(A_VALID_FILE, "NIN_SLIP")).toBeNull();
  });

  it.each([".png", ".jpg", ".jpeg", ".pdf"])("accepts %s", (ext) => {
    expect(validateDocument({ name: `proof${ext}`, size: 1000 }, "PASSPORT")).toBeNull();
  });

  it("ignores the case of the extension, as the server's filter does", () => {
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
    const problem = validateDocument({ name: "photo.jpg", size: 6 * 1024 * 1024 }, "NIN_SLIP");
    expect(problem).not.toBeNull();
    expect(problem!.message).toMatch(/5 MB/);
  });

  it("allows a file of exactly the limit", () => {
    expect(validateDocument({ name: "photo.jpg", size: 5 * 1024 * 1024 }, "NIN_SLIP")).toBeNull();
    expect(validateDocument({ name: "photo.jpg", size: 5 * 1024 * 1024 - 1 }, "NIN_SLIP")).toBeNull();
  });

  it("refuses a document type the server does not know", () => {
    const problem = validateDocument(A_VALID_FILE, "SELFIE_WITH_ID");
    expect(problem).not.toBeNull();
  });

  it("reports the missing file before quibbling about the type", () => {
    const problem = validateDocument(null, "NOT_A_REAL_TYPE");
    expect(problem!.message).toMatch(/NIN|voter|passport|affidavit/i);
  });
});

describe("the document contract against the server", () => {
  const server = read("../../api-server/src/profileChangeRequests.ts");
  const kyc = read("../../api-server/src/kyc.ts");

  it("offers exactly the document types the server accepts", () => {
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
    for (const status of ["PENDING", "PROCESSING"]) {
      const notice = pendingReviewNotice({ ...base, status });
      expect(notice).not.toMatch(/partner|vendor|third[- ]party|provider|bank provider/i);
    }
  });
});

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
    expect(card.indexOf("input-change-last-name")).toBeLessThan(card.indexOf("bvn-match-note"));
  });

  it("calls the button Submit Correction Request", () => {
    expect(raw).toContain("Submit Correction Request");
  });

  it("restricts the file picker to the derived accept list", () => {
    expect(card).toContain("accept={DOCUMENT_ACCEPT_ATTRIBUTE}");
  });

  it("blocks submission while the document is missing or wrong", () => {
    expect(card).toContain("validateDocument(documentFile, documentType)");
    expect(card).toContain("disabled={submit.isPending || !!firstProblem}");
  });

  it("posts multipart, since a JSON helper cannot carry a file", () => {
    expect(card).toContain("requestFormData(");
    expect(card).toContain('credentials: "include"');
    const submitBody = card.slice(card.indexOf("const submit = useMutation"), card.indexOf("const withdraw"));
    expect(submitBody.length).toBeGreaterThan(0);
    expect(submitBody).not.toContain("apiRequest(");
  });

  it("clears the attachment after a submit, so it is not silently reused", () => {
    const onSuccess = card.slice(card.indexOf("const submit = useMutation"), card.indexOf("const withdraw"));
    expect(onSuccess).toContain("setDocumentFile(null)");
  });

  it("does not offer the editable fields while a request is in flight", () => {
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

describe("the admin queue and the verification outcome", () => {
  const raw = read("components/admin/ProfileChangeQueue.tsx");
  const queue = codeOnly(raw);

  it("does not report a failed verification as a success", () => {
    expect(queue).toContain('_result?.verified === false');
    const branch = queue.slice(
      queue.indexOf('_result?.verified === false'),
      queue.indexOf('input.action !== "APPROVE"'),
    );
    expect(branch.length).toBeGreaterThan(0);
    expect(branch).toMatch(/not applied|unchanged/i);
    expect(branch).toContain('variant: "destructive"');
    expect(branch).toContain("return;");
  });

  it("checks `verified` before any success branch, not after", () => {
    const verified = queue.indexOf("_result?.verified === false");
    const wallet = queue.indexOf("_result?.walletName");
    expect(verified).toBeGreaterThan(-1);
    expect(wallet).toBeGreaterThan(-1);
    expect(verified).toBeLessThan(wallet);
  });

  it("does not promise the customer's name changes on a timer", () => {
    expect(queue).not.toContain("nameChangeEffectiveAt");
    expect(queue).not.toContain("describeNameChangeTime");
  });

  it("shows the reviewer the name the bank answers with, read live", () => {
    expect(queue).toContain("packet.providerName");
    expect(queue).toContain("providerName.confirmed");
    expect(raw).toMatch(/has NOT made the amendment yet/);
  });

  it("explains what a blocked approval is waiting for, and offers no way past it", () => {
    /*
     * There is no override any more. The server's gate is the RECORDED partner confirmation, so an
     * "approve anyway" button would be a control that silently did nothing — worse than absent,
     * because an admin would believe they had overridden something. The panel now says which
     * confirmation is missing and sends them to record it.
     */
    expect(queue).toContain("PROVIDER_STEPS_INCOMPLETE");
    expect(queue).toContain("blocked[request.id]");
    const blocked = queue.slice(queue.indexOf("blocked[request.id] && ("));
    expect(blocked).not.toContain('decide(request, "APPROVE", true)');
    expect(blocked).toMatch(/record the confirmation once you have it/i);
  });

  it("has removed the override from the client entirely", () => {
    expect(queue).not.toContain("overrideProviderCheck");
    expect(queue).not.toContain("button-override");
    expect(queue).not.toMatch(/Approve anyway/i);
  });

  it("asks for a note only to decline, since there is nothing left to override", () => {
    expect(queue).toMatch(/Note — required to decline, shown to the customer/);
  });

  it("only offers the re-check on a request that is already decided", () => {
    expect(queue).toContain("button-refresh-wallet-name");
    expect(queue).toContain('request.status !== "PENDING" && request.status !== "PROCESSING"');
  });

  it("can reach decided requests at all, which is what makes a stale name fixable", () => {
    expect(queue).toContain("statusFilter");
    expect(queue).toContain("/api/admin/profile-change-requests?status=");
  });

  it("hides the decision buttons on a request that is already decided", () => {
    expect(queue).toContain('request.status === "PENDING" || request.status === "PROCESSING"');
  });

  it("links to the proof through the tokenised path the server minted", () => {
    expect(queue).toContain("request.documentUrl");
    expect(queue).toContain("target=\"_blank\"");
    expect(queue).not.toContain("documentKey");
  });

  it("says so plainly when a request has no document", () => {
    expect(raw).toContain("predates the requirement");
  });

  it("shows what kind of document was attached", () => {
    expect(queue).toContain("request.documentType");
  });

  it("marks a row that is mid-verification and disables acting on it", () => {
    expect(queue).toContain('request.status === "PROCESSING"');
    expect(queue).toContain('disabled={busyId === request.id || request.status === "PROCESSING"}');
  });

  it("labels the internal reason as internal where it does show it", () => {
    expect(queue).toContain("request.internalFailureReason");
    expect(raw).toMatch(/not shown to the customer/i);
  });
});

describe("the internal failure reason stays internal", () => {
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

    expect(offenders.length).toBeGreaterThan(0);
    for (const file of offenders) {
      expect(file, `${file} renders an internal diagnostic`).toMatch(/^components\/admin\//);
    }
  });
});
