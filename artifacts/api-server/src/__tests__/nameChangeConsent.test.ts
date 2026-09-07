/**
 * A name change the bank cannot act on, and a name change that only half happened.
 * ─────────────────────────────────────────────────────────────────────────────
 * Two separate gaps in one flow.
 *
 * **The bank asks for the customer's authority, by e-mail.** 9PSB expose no rename API: a correction
 * on the account they hold is performed by their operations team from an e-mail carrying the
 * customer's evidence AND the customer's own consent. PulsePay collected the evidence and never
 * collected the consent, so anything forwarded was a fintech asserting a name change on somebody's
 * behalf — which is exactly what a bank will not accept, and why these requests could not move.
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
const { CONSENT_STATEMENT, CONSENT_REQUIRED_CODE, isUsableConsentEmail } = await import(
  "../profileChangeRequests.js"
);

function read(...parts: string[]): string {
  return readFileSync(join(__dirname, "..", ...parts), "utf8");
}
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("the consent statement", () => {
  it("says who receives the documents and what they will do", () => {
    /*
     * A consent statement a customer cannot understand is not consent. Each of these clauses has to
     * be there for the agreement to mean anything months later, when the question is "what did they
     * actually authorise".
     */
    expect(CONSENT_STATEMENT).toMatch(/authorise PulsePay to send this request/i);
    expect(CONSENT_STATEMENT).toMatch(/supporting\s+document/i);
    expect(CONSENT_STATEMENT).toMatch(/bank that holds my account/i);
    expect(CONSENT_STATEMENT).toMatch(/correct the name on it/i);
    expect(CONSENT_STATEMENT).toMatch(/contact me at my email address/i);
  });

  it("has the customer assert the facts, not PulsePay", () => {
    // The bank is being asked to change a name on the strength of this. It has to be first person.
    expect(CONSENT_STATEMENT).toMatch(/^I confirm/);
    expect(CONSENT_STATEMENT).not.toMatch(/PulsePay confirms/i);
  });
});

describe("the address the bank will write to", () => {
  it("accepts an ordinary address", () => {
    for (const email of ["a@b.co", "godson.c@gmail.com", "first+tag@sub.domain.ng"]) {
      expect(isUsableConsentEmail(email), email).toBe(true);
    }
  });

  it("refuses what would make the forwarded packet unusable", () => {
    for (const email of ["", "   ", "nodomain", "no@dot", "two@@at.com", "sp ace@x.com", "@x.com", "a@b."]) {
      expect(isUsableConsentEmail(email), JSON.stringify(email)).toBe(false);
    }
  });

  it("is deliberately shallow", () => {
    /*
     * The address is being RECORDED as the one the customer stood behind, not verified. A strict
     * pattern rejects real addresses and proves nothing about deliverability, so this catches only
     * the shapes that break the e-mail at the other end.
     */
    expect(isUsableConsentEmail("unusual!but#legal@example.com")).toBe(true);
  });
});

describe("the submit route requires it", () => {
  const routes = stripComments(read("routes", "routes.ts"));
  const handler = (() => {
    const at = routes.indexOf('app.post(\n    "/api/profile/change-requests"');
    const alt = routes.indexOf('"/api/profile/change-requests"');
    return routes.slice(at > -1 ? at : alt, (at > -1 ? at : alt) + 9000);
  })();

  it("refuses a request with no consent, with its own code", () => {
    // A generic 400 would leave an older client unable to say what is actually needed.
    expect(handler).toContain("CONSENT_REQUIRED_CODE");
    expect(CONSENT_REQUIRED_CODE).toBe("NAME_CHANGE_CONSENT_REQUIRED");
  });

  it("checks it BEFORE storing anything", () => {
    // A refused request must leave no document behind, exactly as the missing-file check does.
    expect(handler.indexOf("isUsableConsentEmail")).toBeLessThan(
      handler.indexOf("StorageService.putKycDocument"),
    );
  });

  it("stores the address, the moment and the exact wording", () => {
    expect(handler).toContain("consentEmail,");
    expect(handler).toContain("consentGivenAt: new Date()");
    expect(handler).toContain("consentStatement: CONSENT_STATEMENT");
  });

  it("copies the address rather than reading it back from the user later", () => {
    /*
     * An e-mail changed after consent must not silently rewrite what was consented to, and the
     * forwarded packet has to be able to say which address authorised it.
     */
    expect(handler).toContain("const consentEmail = String(req.body?.consentEmail ?? \"\").trim()");
  });

  it("publishes the wording so the client cannot carry its own copy", () => {
    const contract = routes.slice(routes.indexOf("requestableFields"), routes.indexOf("requestableFields") + 2500);
    expect(contract).toContain("statement: CONSENT_STATEMENT");
  });
});

describe("an operator can retrieve what has to be forwarded", () => {
  const routes = stripComments(read("routes", "routes.ts"));
  const packet = (() => {
    const at = routes.indexOf('"/api/admin/profile-change-requests/:id/packet"');
    return routes.slice(at, at + 5000);
  })();

  it("exists at all", () => {
    /*
     * Before this, the only route to a document was a 60-second token minted inside the PENDING queue
     * listing — so after the decision the document was unreachable, and a token that expired while
     * the operator was writing the e-mail could not be renewed.
     */
    expect(packet.length).toBeGreaterThan(100);
  });

  it("is compliance-gated like the queue it serves", () => {
    expect(packet).toContain("isComplianceAdminMiddleware");
  });

  it("carries the consent, and says plainly when there is none", () => {
    // A request submitted before consent was captured cannot be forwarded; the operator has to see
    // that rather than send an incomplete packet and wait.
    expect(packet).toContain("row.consentGivenAt");
    expect(packet).toContain("statement: row.consentStatement");
    expect(packet).toMatch(/consent: row\.consentGivenAt/);
  });

  it("mints a fresh short-lived document link, never the storage key", () => {
    expect(packet).toContain("generateDocToken(row.userId, row.documentKey)");
    expect(packet).not.toContain("documentKey: row.documentKey");
  });

  it("identifies the account the bank has to change", () => {
    expect(packet).toContain("accountNumber: account.accountNumber");
    expect(packet).toContain("accountName: account.accountName");
  });

  it("audits every retrieval", () => {
    // This hands an operator a customer's identity document. Who fetched it and when is the only
    // record that can answer a later question about it.
    expect(packet).toContain('auditLog(req, "PROFILE_CHANGE_PACKET_VIEW"');
  });
});

describe("an approved name reaches the places that show it", () => {
  const promoter = stripComments(read("nameChangePromoter.ts"));

  it("updates the account name, not only the user row", () => {
    /*
     * `virtual_accounts.account_name` is what an account-name enquiry returns — the name a stranger
     * checks before sending money, and the one the customer's own Add money screen shows. It was
     * written once at provisioning and never again.
     */
    expect(promoter).toContain("update(virtualAccounts)");
    expect(promoter).toContain("accountName: fullName");
  });

  it("does it after the user row is written, not at approval time", () => {
    // An hour earlier the name was still the old one; a copy taken then would have propagated it.
    expect(promoter.indexOf("promoteNamePatch")).toBeLessThan(promoter.indexOf("update(virtualAccounts)"));
  });

  it("does not let that write undo the name change", () => {
    // The `users` write is the change. If the account-name copy fails the customer's name is still
    // correct everywhere that reads `users`, so it is reported rather than thrown.
    const at = promoter.indexOf("update(virtualAccounts)");
    const around = promoter.slice(at - 400, at + 500);
    expect(around).toContain("try {");
    expect(around).toContain("onStaleSurface");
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
