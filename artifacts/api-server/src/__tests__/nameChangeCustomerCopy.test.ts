// Everything a customer receives about a name change, and what it must never say.
//
// ## Why this is separate from the UI sweep
//
// `pulsepay-web/src/__tests__/no-vendor-names-in-ui.test.ts` walks the web and mobile source and fails
// on a vendor name. It cannot see any of this: emails and push notifications are composed on the SERVER,
// so the most detailed customer-facing writing in the whole flow — the message explaining what happened
// to their name and their card — sat outside every guard.
//
// The rule: a customer sees PulsePay's process. Which institution holds the account number or issues the
// plastic is PulsePay's business, it changes over time, and naming a partner in customer copy is a
// sentence that becomes false the day the partner does.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// `profileChangeRequests` reaches the database module transitively, so the connection string has to
// exist before it is imported. Nothing here touches a database.
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { profileChangeApprovedEmailHtml, profileChangeRejectedEmailHtml } = await import("../email");
const { VERIFICATION_FAILED_CUSTOMER_MESSAGE, VERIFICATION_SUCCEEDED_CUSTOMER_MESSAGE } =
  await import("../profileChangeRequests");

/** Every partner named anywhere in the codebase. None may reach a customer. */
const VENDORS = [
  /9PSB/i,
  /9\s*Payment\s*Service\s*Bank/i,
  /Swerv/i,
  /Allawee/i,
  /Flutterwave/i,
  /VTpass/i,
];

/**
 * Euphemisms are barred too. "Our banking partner cannot change it" tells the customer there is a third
 * party between them and their money without telling them anything useful, and invites the question the
 * sentence was trying to avoid.
 */
const EUPHEMISMS = [/banking partner/i, /partner bank/i, /our provider/i, /third[- ]party/i];

const CARD_OUTCOMES = ["NONE", "UPDATED", "REPLACEMENT_REQUIRED"] as const;

function assertNoVendor(text: string, what: string) {
  for (const vendor of VENDORS) {
    expect(text, `${what} names a partner: ${vendor}`).not.toMatch(vendor);
  }
  for (const euphemism of EUPHEMISMS) {
    expect(text, `${what} hints at a third party: ${euphemism}`).not.toMatch(euphemism);
  }
}

describe("the emails a customer receives", () => {
  it("names no partner when the change is applied, whatever happened to the card", () => {
    for (const card of CARD_OUTCOMES) {
      assertNoVendor(
        profileChangeApprovedEmailHtml("Godson", "Last name: Base → Chukwuemeka", {
          nameChanged: true,
          card,
        }),
        `approved email (card: ${card})`,
      );
    }
  });

  it("names no partner when the change is refused", () => {
    // The tempting place to explain a refusal by pointing at somebody else.
    assertNoVendor(
      profileChangeRejectedEmailHtml(
        "Godson",
        "Last name: Base → Chukwuemeka",
        "The document did not match your records.",
      ),
      "rejected email",
    );
  });

  it("names no partner in the fixed customer messages", () => {
    assertNoVendor(VERIFICATION_FAILED_CUSTOMER_MESSAGE, "verification-failed message");
    assertNoVendor(VERIFICATION_SUCCEEDED_CUSTOMER_MESSAGE, "verification-succeeded message");
  });
});

describe("the push notification", () => {
  const routes = readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8");
  const approvalBlock = (() => {
    const at = routes.indexOf('dedupeKey: `profile-change-${id}-approved`');
    expect(at, "the approval notification should exist").toBeGreaterThan(-1);
    // Backwards far enough to include the title and body it was composed with.
    return routes.slice(Math.max(0, at - 900), at);
  })();

  it("names no partner", () => {
    assertNoVendor(approvalBlock, "approval notification");
  });

  it("tells them about a replacement card in the notification, not only in the email", () => {
    // An email may go unread. The notification is what a customer actually sees, and a card that
    // silently keeps the old name is the thing they would otherwise report as a bug.
    expect(approvalBlock).toMatch(/replacement card/i);
  });

  it("composes the sentence in English, not by printing a state name", () => {
    // Asserted on the prose the customer receives rather than on the source, which legitimately names
    // the state in its condition — `cardOutcome === "REPLACEMENT_REQUIRED" ? …`.
    const sentence = approvalBlock.slice(approvalBlock.indexOf("? `"), approvalBlock.indexOf("` \n"));
    expect(sentence).toMatch(/you'll need a replacement card to show your new name/i);
    expect(sentence).not.toMatch(/REPLACEMENT_REQUIRED|NOT_APPLICABLE|CONFIRMED/);
  });
});

describe("no internal state name reaches the customer", () => {
  it("is absent from every rendered email", () => {
    // BANK, CARD, REQUIRED, SENT, CONFIRMED, REPLACEMENT_REQUIRED and NOT_APPLICABLE are bookkeeping.
    // Checked against real output, so it holds however the template is refactored.
    for (const card of CARD_OUTCOMES) {
      const email = profileChangeApprovedEmailHtml("Godson", "Last name: Base → Chukwuemeka", {
        nameChanged: true,
        card,
      });
      expect(email).not.toMatch(/REPLACEMENT_REQUIRED|NOT_APPLICABLE|\bCONFIRMED\b/);
    }
  });
});

describe("what the customer is told is PulsePay's own process", () => {
  it("says the request was processed, not that a partner did something", () => {
    const email = profileChangeApprovedEmailHtml("Godson", "Last name: Base → Chukwuemeka", {
      nameChanged: true,
      card: "REPLACEMENT_REQUIRED",
    });
    expect(email).toMatch(/Your request has been processed/i);
    // And the card sentence explains the consequence without explaining our supply chain.
    expect(email).toMatch(/cannot be changed on the one you have now/i);
    expect(email).not.toMatch(/issuer/i);
  });
});
