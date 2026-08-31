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
  requestPayload,
  statusPresentation,
  validateDraft,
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

  it("offers the request flow to everybody, not only when allowNameEdit is set", () => {
    // The card must not be inside the allowNameEdit branch, which is the old inverted flow.
    const cardAt = profile.indexOf("<ChangeRequestCard");
    const gateAt = profile.indexOf("{allowNameEdit && (");
    expect(cardAt).toBeGreaterThan(-1);
    expect(gateAt).toBeGreaterThan(-1);
    expect(cardAt).toBeLessThan(gateAt);
  });

  it("keeps the admin-granted one-time edit as the exception", () => {
    // Still honoured — it is the support escape hatch for what this flow cannot express.
    expect(profile).toContain("allowNameEdit");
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
