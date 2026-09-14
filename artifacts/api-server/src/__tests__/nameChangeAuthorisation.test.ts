/**
 * A name change nobody signed for, and a name change that only half happened.
 * ─────────────────────────────────────────────────────────────────────────────
 * Two separate gaps in one flow.
 *
 * **Nobody had instructed the change.** A correction alters the name on a real account, and the only
 * things on file were a document showing a spelling and a sentence the customer typed. Neither is an
 * instruction. The first attempt at fixing this asked the customer to tick a consent box and supply
 * an e-mail address, and it was the wrong instrument twice over:
 *
 *   · a tick records that a screen was passed, not that a person asked for anything;
 *   · the wording it asked them to agree to had PulsePay forwarding their documents to a third party
 *     and warned them that party might get in touch — which is not what happens, and is not
 *     something a PulsePay customer should have been reading at all. PulsePay holds the account and
 *     makes the correction itself.
 *
 * The authority is now a DOCUMENT: a letter the customer writes, signs and dates, addressed to
 * PulsePay. It is in their words, it can be produced years later exactly as written, and it does not
 * describe anybody but us.
 *
 * **And an approved change did not reach everywhere the name lives.** The sweep wrote `users` and
 * re-synced the card issuer. It did not touch `virtual_accounts.account_name`, which is the name
 * returned by an ACCOUNT NAME ENQUIRY — what a stranger sees when they check the account before
 * paying, and what the customer's own Add money screen shows. So a corrected name was still the old
 * name in the one place somebody looks before parting with money.
 */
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

/** The submit handler, sliced out so assertions cannot match a coincidence elsewhere. */
const SUBMIT = (() => {
  const from = ROUTES.indexOf('"/api/profile/change-requests"');
  const to = ROUTES.indexOf("/withdraw", from);
  return ROUTES.slice(from, to);
})();

describe("what the customer is asked for", () => {
  it("is a letter they write, not a statement they agree to", () => {
    /*
     * The guidance tells them what to PUT IN a letter. A statement to agree to would read as
     * first-person prose ("I confirm…", "I authorise…") — the shape of the thing this replaced.
     */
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
    /*
     * Both, because a letter naming only the new spelling cannot be matched to an account, and one
     * naming only the old spelling does not say what to change it to. A reviewer holding either
     * alone has to go back to the customer.
     */
    const all = AUTHORISATION_LETTER_POINTS.join(" | ").toLowerCase();
    expect(all).toMatch(/as it appears on your account/);
    expect(all).toMatch(/corrected name/);
  });

  it("addresses the letter to PulsePay and to nobody else", () => {
    /*
     * THE point of this change. Not one word of what a customer reads may name, imply or describe a
     * third party — no bank, no partner, no provider, no "they".
     */
    const customerFacing = [AUTHORISATION_LETTER_SUMMARY, ...AUTHORISATION_LETTER_POINTS].join(" ");
    expect(customerFacing).toContain("PulsePay");
    expect(customerFacing).not.toMatch(/\bbank\b/i);
    expect(customerFacing).not.toMatch(/partner|third party|provider|forward/i);
  });
});

describe("the submit route requires it", () => {
  it("refuses a request with no letter, under its own code", () => {
    /*
     * A distinct code, not the document one. A client that cannot tell "you forgot the proof" from
     * "you forgot the letter" shows the wrong instruction, and the customer attaches the same file
     * again.
     */
    expect(AUTHORISATION_LETTER_REQUIRED_CODE).toBe("NAME_CHANGE_AUTHORISATION_REQUIRED");
    expect(SUBMIT).toContain("code: AUTHORISATION_LETTER_REQUIRED_CODE");
    expect(SUBMIT).toContain("code: SUPPORTING_DOCUMENT_REQUIRED_CODE");
  });

  it("parses two named files, so a letter cannot arrive as the proof", () => {
    expect(SUBMIT).toContain('{ name: "document", maxCount: 1 }');
    expect(SUBMIT).toContain('{ name: "authorisationLetter", maxCount: 1 }');
  });

  it("refuses before anything is stored", () => {
    /*
     * The refusal has to come first. Storing the proof and then rejecting for a missing letter
     * leaves an orphaned identity document in the bucket for a request that never existed.
     */
    const refusal = SUBMIT.indexOf("AUTHORISATION_LETTER_REQUIRED_CODE");
    const storage = SUBMIT.indexOf("StorageService.putKycDocument");
    expect(refusal).toBeGreaterThan(-1);
    expect(storage).toBeGreaterThan(-1);
    expect(refusal).toBeLessThan(storage);
  });

  it("checks the bytes of BOTH files, not just the proof", () => {
    /*
     * An unopenable proof can be re-requested. An unopenable letter means there is no instruction on
     * file at all, and a reviewer cannot tell that from a valid one until they click it.
     */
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
    // The columns still exist for the rows that carry them; nothing new writes them.
    expect(SUBMIT).not.toContain("consentGivenAt");
    expect(SUBMIT).not.toContain("consentStatement");
    expect(SUBMIT).not.toContain("consentEmail");
  });
});

describe("nothing a customer reads names a third party", () => {
  /*
   * Swept across every surface of this flow rather than asserted on one string, because the framing
   * came back in four places last time: the server contract, the two forms, and the shared logic.
   */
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
      /*
       * Comments are stripped first, so the notes explaining what was removed and why do not trip
       * this — the assertion is about what reaches a SCREEN. `9psb` is matched too: it appears
       * legitimately in explanatory comments elsewhere in the tree, and must never appear in a
       * string a customer sees.
       */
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
    /*
     * The same rule as the proof. A durable URL to a signed customer letter is a standing
     * disclosure that outlives the review and cannot be revoked.
     */
    expect(PACKET).toContain("generateDocToken(row.userId, row.authorisationLetterKey)");
    expect(PACKET).not.toContain("authorisationLetterKey: row.authorisationLetterKey");
    expect(PACKET).not.toContain("documentKey: row.documentKey");
  });

  it("audits every view, because it hands over identity documents", () => {
    expect(PACKET).toContain('auditLog(req, "PROFILE_CHANGE_PACKET_VIEW"');
  });

  it("names the account and the name currently on it", () => {
    // The string the letter has to match. Left to infer it from the diff, a reviewer compares the
    // letter against the wrong value.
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
    /*
     * The ownership half is what makes the widened match safe. A signed token proves we minted it;
     * it does not prove it names this customer's document.
     */
    expect(DOCS).toContain("eq(profileChangeRequests.userId, claim.userId)");
    expect(DOCS).toContain('logSecurityEvent("idor_attempt"');
  });

  it("serves the column the token actually named", () => {
    /*
     * Returning `documentKey` unconditionally would hand a reviewer the PROOF when they asked for
     * the LETTER — same customer, so not a disclosure, but they would be shown the wrong document
     * and told it was the authority. Worse than an error.
     */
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
    /*
     * Reversed deliberately, and the reversal is the fix rather than a retreat.
     *
     * `virtual_accounts.account_name` is what an account-name enquiry returns — the name a
     * stranger checks before sending money. This sweep used to compose `First Last` and write it
     * there. The intent was right; the value could only ever be wrong, because the enquiry is
     * answered by the BANK, who compose the name themselves and expose no rename call. Our
     * version disagrees with theirs in wording and in word order, which is exactly what
     * psb-account-name-source.test.ts documents as a bug.
     *
     * This is the self-serve `allowNameEdit` path: nobody has sent the bank an ID and an
     * authorisation letter, so the bank still holds the old name — and that IS what a payer will
     * be shown. Leaving the column alone is the honest behaviour. Writing our optimistic version
     * would tell the customer their funding screen shows a name payers will not see.
     */
    expect(promoter).not.toContain("update(virtualAccounts)");
    expect(promoter).not.toContain("accountName: fullName");
  });

  it("reports the account name as a surface it cannot fix", () => {
    /*
     * The divergence is real and has to be visible; the alternative to writing a wrong value is
     * saying so, not saying nothing.
     */
    expect(promoter).toContain("virtual_accounts.account_name");
    expect(promoter).toContain("onStaleSurface");
  });

  it("the mirror lives on the reviewed path, where the bank has actually agreed", () => {
    /*
     * The one place a wallet name IS written: an approval, which happens only after the bank
     * confirms the amendment, and which mirrors their exact string rather than composing one.
     */
    const apply = stripComments(read("nameChangeApply.ts"));
    expect(apply).toContain("export async function mirrorWalletName");
    expect(apply).toContain("heldName");
    // Scoped to the confirmed wallet, not every row the customer has.
    expect(apply).toContain("eq(virtualAccounts.accountNumber, input.accountNumber)");
  });

  it("reports the card face, which no write can fix", () => {
    /*
     * `virtual_cards.name_on_card` is embossed at the issuer when the card is created and there is no
     * rename API for a card — only a reissue changes it. Reported rather than silently wrong, because
     * a customer whose name is corrected everywhere except the card they show a merchant will ask.
     */
    expect(promoter).toContain("virtual_cards.name_on_card");
  });
});
