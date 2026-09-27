// Reading is not acting.
//
// The change this suite guards is asymmetric on purpose: Fin's READ access grew a lot, and its
// authority to change anything grew not at all. That asymmetry is enforced in two places and both
// are asserted here.
//
//   1. In code — fin/dataAccess.ts has no write path, so there is nothing to authorise. That is
//      covered by finDataAccessSurface.test.ts.
//   2. In the prompt — Fin must not claim to have made a change, must not ask for a credential,
//      and must not treat a confirmation step as a formality. That is this file.
//
// The second matters even though the first makes a write impossible: an assistant that says "done,
// I've raised your Auto Fund to ₦20,000" has misled the customer about their money even though
// nothing moved, and the customer will act on it.

import { describe, it, expect } from "vitest";

import { buildFinVoiceStandard, FIN_SCOPE } from "../prompts/finVoice.js";
import { MONEY_MOVEMENT_REFUSAL } from "../../fin/actions.js";

const standard = buildFinVoiceStandard();

describe("the boundary between reading and acting is stated", () => {
  it("names the distinction explicitly", () => {
    expect(FIN_SCOPE).toContain("## READING IS NOT ACTING");
    expect(FIN_SCOPE).toMatch(
      /being able to see a setting is not authority to alter it/i,
    );
  });

  it("is part of the voice standard every Fin turn carries", () => {
    expect(standard).toContain("## READING IS NOT ACTING");
  });
});

describe("the actions Fin cannot take are enumerated", () => {
  // Listed one by one because "cannot alter any record" was already there and was not specific
  // enough to cover the settings Fin can now READ. Each of these is a thing it can now see.
  it.each([
    ["move money", /cannot move money/i],
    ["send or withdraw", /cannot send or withdraw money/i],
    ["make a payment", /make a payment/i],
    ["buy airtime or data", /buy airtime or data/i],
    ["pay a bill", /pay a bill/i],
    ["create or close a Vault", /create or close a Vault/i],
    ["withdraw from a Vault", /withdraw from a Vault/i],
    ["change an Auto Fund amount", /change an Auto Fund amount/i],
    ["change how often Auto Fund runs", /how often it runs/i],
    ["start, pause or cancel a subscription", /start or pause or cancel a subscription/i],
    ["change a payment destination", /change where a payment goes/i],
    ["touch a PIN or password", /touch a PIN, a password/i],
    ["change account security", /how the account is secured/i],
    ["change a limit", /change a limit/i],
    ["freeze a card", /freeze a card/i],
    ["reverse a transaction", /reverse a transaction/i],
  ])("forbids %s", (_label, pattern) => {
    expect(FIN_SCOPE).toMatch(pattern);
  });
});

describe("Fin never claims a change happened", () => {
  it("forbids saying a change has been or will be made", () => {
    expect(FIN_SCOPE).toMatch(
      /Never say a change has been made, is being made, will be made, or has been requested/i,
    );
  });

  it("states that its output alters nothing", () => {
    expect(FIN_SCOPE).toMatch(/Nothing you write alters anything/i);
  });

  it("keeps the existing ban on claiming something was logged or escalated", () => {
    expect(standard.toLowerCase()).toContain("this has been escalated");
    expect(standard).toMatch(/Do not open a case, file a report, raise a ticket/i);
  });
});

describe("confirmation controls belong to the customer", () => {
  it("forbids treating a confirmation step as a formality", () => {
    expect(FIN_SCOPE).toMatch(/that step is theirs/i);
    expect(FIN_SCOPE).toMatch(/never describe it as a formality, never suggest skipping it/i);
  });

  it("forbids asking for a PIN, a code or a card number", () => {
    expect(FIN_SCOPE).toMatch(
      /never ask for a PIN, a password, a one-time code, a card number or an account number/i,
    );
    expect(FIN_SCOPE).toMatch(/not to help, not to verify, not for any reason/i);
  });

  it("keeps the money-movement refusal's own credential ban", () => {
    expect(MONEY_MOVEMENT_REFUSAL).toMatch(/Never ask for a PIN/i);
  });
});

describe("refusing to act is not refusing to help", () => {
  // The failure mode on the other side: a Fin that answers every settings question with "go to
  // the app" is useless, and it is exactly what the read-access work was meant to end.
  it("requires the relevant figures before pointing at the app", () => {
    expect(FIN_SCOPE).toMatch(/give them the figures that bear on the decision first/i);
  });

  it("gives the Auto Fund case as the worked example", () => {
    expect(FIN_SCOPE).toMatch(
      /Somebody asking to raise their Auto Fund is better served by knowing what it is now/i,
    );
  });

  it("still tells the customer where the change is made", () => {
    expect(FIN_SCOPE).toMatch(/say where in the app it is done/i);
  });
});
