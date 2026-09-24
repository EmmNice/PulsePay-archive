import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const {
  AUTHORISATION_LETTER_REQUIRED_CODE,
  AUTHORISATION_LETTER_POINTS,
  AUTHORISATION_LETTER_SUMMARY,
} = await import("../profileChangeRequests.js");

function read(...parts: string[]): string {
  return readFileSync(join(__dirname, "..", ...parts), "utf8");
}
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const ROUTES = stripComments(read("routes", "routes.ts"));

const SUBMIT = (() => {
  const from = ROUTES.indexOf('"/api/profile/change-requests"');
  const to = ROUTES.indexOf("/withdraw", from);
  return ROUTES.slice(from, to);
})();

describe("what the customer is asked for", () => {
  it("is a letter they write, not a statement they agree to", () => {
    expect(AUTHORISATION_LETTER_SUMMARY).toMatch(/letter/i);
    expect(AUTHORISATION_LETTER_SUMMARY).toMatch(/signed/i);
    expect(AUTHORISATION_LETTER_SUMMARY).not.toMatch(/^I confirm|^I authorise/i);
  });

  it("asks for the signature and the date, which are what make it an instruction", () => {
    const all = AUTHORISATION_LETTER_POINTS.join(" | ").toLowerCase();
    expect(all).toContain("signature");
    expect(all).toContain("date");
  });

  it("asks for both the current and the corrected name", () => {
    const all = AUTHORISATION_LETTER_POINTS.join(" | ").toLowerCase();
    expect(all).toMatch(/as it appears on your account/);
    expect(all).toMatch(/corrected name/);
  });

  it("addresses the letter to PulsePay and to nobody else", () => {
    const customerFacing = [AUTHORISATION_LETTER_SUMMARY, ...AUTHORISATION_LETTER_POINTS].join(" ");
    expect(customerFacing).toContain("PulsePay");
    expect(customerFacing).not.toMatch(/\bbank\b/i);
    expect(customerFacing).not.toMatch(/partner|third party|provider|forward/i);
  });
});

describe("the submit route requires it", () => {
  it("refuses a request with no letter, under its own code", () => {
    expect(AUTHORISATION_LETTER_REQUIRED_CODE).toBe("NAME_CHANGE_AUTHORISATION_REQUIRED");
    expect(SUBMIT).toContain("code: AUTHORISATION_LETTER_REQUIRED_CODE");
    expect(SUBMIT).toContain("code: SUPPORTING_DOCUMENT_REQUIRED_CODE");
  });

  it("parses two named files, so a letter cannot arrive as the proof", () => {
    expect(SUBMIT).toContain('{ name: "document", maxCount: 1 }');
    expect(SUBMIT).toContain('{ name: "authorisationLetter", maxCount: 1 }');
  });

  it("refuses before anything is stored", () => {
    const refusal = SUBMIT.indexOf("AUTHORISATION_LETTER_REQUIRED_CODE");
    const storage = SUBMIT.indexOf("StorageService.putKycDocument");
    expect(refusal).toBeGreaterThan(-1);
    expect(storage).toBeGreaterThan(-1);
    expect(refusal).toBeLessThan(storage);
  });

  it("checks the bytes of BOTH files, not just the proof", () => {
    const at = SUBMIT.indexOf("validateDocumentBytes");
    expect(at).toBeGreaterThan(-1);
    const around = SUBMIT.slice(at - 400, at + 400);
    expect(around).toContain("proofFile");
    expect(around).toContain("letterFile");
  });

  it("stores the letter and records its key on the row", () => {
    expect(SUBMIT).toContain("authorisationLetterKey = await StorageService.putKycDocument");
    expect(SUBMIT).toContain("authorisationLetterKey,");
  });

  it("no longer records a tick-box or an address to forward to", () => {
    expect(SUBMIT).not.toContain("consentGivenAt");
    expect(SUBMIT).not.toContain("consentStatement");
    expect(SUBMIT).not.toContain("consentEmail");
  });
});

describe("nothing a customer reads names a third party", () => {
  const SURFACES: Array<[string, string]> = [
    ["server contract", stripComments(read("profileChangeRequests.ts"))],
    [
      "mobile form",
      stripComments(
        readFileSync(
          join(__dirname, "..", "..", "..", "pulsepay-mobile", "app", "name-change.tsx"),
          "utf8",
        ),
      ),
    ],
    [
      "mobile logic",
      stripComments(
        readFileSync(
          join(__dirname, "..", "..", "..", "pulsepay-mobile", "lib", "changeRequestLogic.ts"),
          "utf8",
        ),
      ),
    ],
    [
      "web form",
      stripComments(
        readFileSync(
          join(
            __dirname, "..", "..", "..", "pulsepay-web", "src", "features", "profile",
            "ChangeRequestCard.tsx",
          ),
          "utf8",
        ),
      ),
    ],
    [
      "web logic",
      stripComments(
        readFileSync(
          join(
            __dirname, "..", "..", "..", "pulsepay-web", "src", "features", "profile",
            "changeRequestLogic.ts",
          ),
          "utf8",
        ),
      ),
    ],
  ];

  for (const [label, source] of SURFACES) {
    it(`${label} does not tell a customer their request goes to a bank`, () => {
      expect(source, `${label} still mentions a bank in live code`).not.toMatch(
        /the bank that holds|to the bank|your bank\b|Email the bank/i,
      );
      expect(source, `${label} still names the provider`).not.toMatch(/9psb/i);
      expect(source, `${label} still mentions a banking partner`).not.toMatch(/banking partner/i);
    });
  }
});

describe("an operator can retrieve what was signed", () => {
  const PACKET = (() => {
    const from = ROUTES.indexOf('"/api/admin/profile-change-requests/:id/packet"');
    const to = ROUTES.indexOf('"/api/admin/profile-change-requests/:id/review"', from);
    return ROUTES.slice(from, to);
  })();

  it("exists and is compliance-gated", () => {
    expect(PACKET.length).toBeGreaterThan(200);
    expect(PACKET).toContain("isComplianceAdminMiddleware");
  });

  it("returns a fresh token for the letter, never its storage key", () => {
    expect(PACKET).toContain("generateDocToken(row.userId, row.authorisationLetterKey)");
    expect(PACKET).not.toContain("authorisationLetterKey: row.authorisationLetterKey");
    expect(PACKET).not.toContain("documentKey: row.documentKey");
  });

  it("audits every view, because it hands over identity documents", () => {
    expect(PACKET).toContain('auditLog(req, "PROFILE_CHANGE_PACKET_VIEW"');
  });

  it("names the account and the name currently on it", () => {
    expect(PACKET).toContain("accountNumber: account.accountNumber");
    expect(PACKET).toContain("accountName: account.accountName");
  });

  it("no longer surfaces the old consent record", () => {
    expect(PACKET).not.toMatch(/consent: row\.consentGivenAt/);
    expect(PACKET).not.toContain("statement: row.consentStatement");
  });
});

describe("the document route serves either file, and only to its owner", () => {
  const DOCS = (() => {
    const from = ROUTES.indexOf('"/api/profile-change-requests/docs/:token"');
    return ROUTES.slice(from, from + 4000);
  })();

  it("matches the token against both columns", () => {
    expect(DOCS).toContain("eq(profileChangeRequests.documentKey, claim.docPath)");
    expect(DOCS).toContain("eq(profileChangeRequests.authorisationLetterKey, claim.docPath)");
  });

  it("still binds to the customer who owns the request", () => {
    expect(DOCS).toContain("eq(profileChangeRequests.userId, claim.userId)");
    expect(DOCS).toContain('logSecurityEvent("idor_attempt"');
  });

  it("serves the column the token actually named", () => {
    expect(DOCS).toContain("matched.documentKey === claim.docPath");
    expect(DOCS).toContain("matched.authorisationLetterKey === claim.docPath");
  });

  it("reads from the database value, never from the token", () => {
    expect(DOCS).toContain("StorageService.getDocument(owned.documentKey)");
  });
});

describe("an approved name reaches the places that show it", () => {
  const promoter = stripComments(read("nameChangePromoter.ts"));

  it("does NOT write a locally composed name into the account-name column", () => {
    expect(promoter).not.toContain("update(virtualAccounts)");
    expect(promoter).not.toContain("accountName: fullName");
  });

  it("reports the account name as a surface it cannot fix", () => {
    expect(promoter).toContain("virtual_accounts.account_name");
    expect(promoter).toContain("onStaleSurface");
  });

  it("the mirror lives on the reviewed path, where the bank has actually agreed", () => {
    const apply = stripComments(read("nameChangeApply.ts"));
    expect(apply).toContain("export async function mirrorWalletName");
    expect(apply).toContain("heldName");
    expect(apply).toContain("eq(virtualAccounts.accountNumber, input.accountNumber)");
  });

  it("reports the card face, which no write can fix", () => {
    expect(promoter).toContain("virtual_cards.name_on_card");
  });
});
