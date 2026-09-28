// Approving a change-of-name or date-of-birth form confirms it to the customer, automatically, and
// without promising anything that will not happen.
//
// ## The claim that was in it
//
// "If you hold a PulsePay card, it will be updated with your new name automatically."
//
// That cannot happen. The name is embossed when the card is made and the card provider has no rename
// operation — `updateCustomerContact` takes an email and a phone number and nothing else — so an
// existing card keeps the name it was made with until it is replaced. A customer told their card would
// update, who then looks at the old name on it, has been given a reason to distrust the rest.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { profileChangeApprovedEmailHtml } from "../email";

const SUMMARY = "Last name: Base → Chukwuemeka";

describe("the confirmation email", () => {
  const nameEmail = profileChangeApprovedEmailHtml("Godson", SUMMARY, { nameChanged: true });

  it("says what changed, using the request's own summary", () => {
    expect(nameEmail).toContain(SUMMARY);
    expect(nameEmail).toMatch(/What changed/);
  });

  it("tells the customer the request was processed, not that a partner did something", () => {
    expect(nameEmail).toMatch(/Your request has been processed/i);
    expect(nameEmail).toMatch(/Nothing else is needed from you/i);
  });

  it("names no banking or card partner", () => {
    // The customer does not need to know who issues the account number or the plastic, and naming a
    // partner in customer copy becomes wrong the day the partner changes.
    expect(nameEmail).not.toMatch(/9PSB|9 Payment Service|Swerv/i);
  });

  it("explains that older receipts keep the old name, so it does not read as a fault", () => {
    expect(nameEmail).toMatch(/keep the name they were issued with/i);
  });

  it("still tells them what to do if they did not ask for it", () => {
    expect(nameEmail).toMatch(/did not request this/i);
  });
});

describe("what it says about the card is the recorded outcome, never an assumption", () => {
  it("says nothing about a card when the customer holds none", () => {
    const email = profileChangeApprovedEmailHtml("Godson", SUMMARY, {
      nameChanged: true,
      card: "NONE",
    });
    expect(email).not.toMatch(/replacement card/i);
    expect(email).not.toMatch(/Your card carries/i);
  });

  it("says a replacement is needed, plainly, when that is the actual outcome", () => {
    // The issuer has no rename operation, so the card they hold cannot show the new name. Saying
    // otherwise leaves a customer staring at the old name wondering whether the change worked.
    const email = profileChangeApprovedEmailHtml("Godson", SUMMARY, {
      nameChanged: true,
      card: "REPLACEMENT_REQUIRED",
    });
    expect(email).toMatch(/cannot be changed on the one you have now/i);
    expect(email).toMatch(/need a replacement card/i);
    expect(email).toMatch(/current card keeps working/i);
  });

  it("confirms the card only when the issuer actually confirmed it", () => {
    const email = profileChangeApprovedEmailHtml("Godson", SUMMARY, {
      nameChanged: true,
      card: "UPDATED",
    });
    expect(email).toMatch(/Your card carries the new name/i);
    expect(email).not.toMatch(/replacement card/i);
  });

  it("never claims an existing card renames itself", () => {
    for (const card of ["NONE", "UPDATED", "REPLACEMENT_REQUIRED"] as const) {
      const email = profileChangeApprovedEmailHtml("Godson", SUMMARY, { nameChanged: true, card });
      expect(email).not.toMatch(/updated with your new name automatically/i);
    }
  });
});

describe("a date-of-birth correction", () => {
  const dobEmail = profileChangeApprovedEmailHtml("Godson", "Date of birth: 1990-01-01 → 1991-02-02");

  it("says nothing about the card or beneficiaries, because neither is involved", () => {
    // Scoped to the sentences, not the word: the shared email wrapper's own markup mentions "card".
    expect(dobEmail).not.toMatch(/name printed on it/i);
    expect(dobEmail).not.toMatch(/when the card is next replaced/i);
    expect(dobEmail).not.toMatch(/saved as a beneficiary/i);
  });

  it("still confirms what changed", () => {
    expect(dobEmail).toContain("Date of birth: 1990-01-01 → 1991-02-02");
  });
});

describe("the approval path sends it", () => {
  const routes = readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8");

  it("emails the customer on approval, passing the recorded card outcome", () => {
    expect(routes).toMatch(/profileChangeApprovedEmailHtml\(/);
    expect(routes).toMatch(/\{ nameChanged: nameWasRequested, card: cardOutcome \}/);
  });

  it("derives the card outcome from the recorded step rather than guessing", () => {
    expect(routes).toMatch(/const cardOutcome:/);
    expect(routes).toMatch(/providerSteps\.find\(\(s\) => s\.provider === "CARD"\)/);
    expect(routes).toMatch(/card\.state === "REPLACEMENT_REQUIRED"/);
  });

  it("tells them in the push notification too when a replacement is needed", () => {
    // The email may go unread; the notification is what they actually see.
    expect(routes).toMatch(/you'll need a replacement card to show your new name/i);
  });

  it("addresses them by their NEW first name when the name changed", () => {
    // Greeting a customer by the name they just replaced would undercut the whole message.
    expect(routes).toMatch(/nameWasRequested \? intendedName\.firstName : user\.firstName/);
  });
});
