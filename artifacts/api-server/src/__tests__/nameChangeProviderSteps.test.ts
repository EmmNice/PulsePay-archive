// Provider confirmation first, PulsePay approval second.
//
// ## The order this enforces
//
// A customer asks for a name change. We send the bank what it needs, and the card issuer what it needs.
// Each partner confirms they have done their part. ONLY THEN may staff approve, and approving applies
// the change to everything PulsePay owns.
//
// ## Why the confirmation is recorded rather than looked up
//
// The previous design asked the bank, live, at the instant somebody pressed approve, and refused if
// that one call did not come back with the new name. Two things were wrong with it:
//
//   - an unrelated outage, or a bank that confirms by email rather than over an API, became a reason
//     the customer's request could not complete;
//   - the only way through was a free-text "override" note, so "the bank has confirmed and our call
//     failed" and "nobody has confirmed anything" were told apart by how carefully somebody typed.
//
// The live enquiry still runs. It can SATISFY the bank step on its own — the bank demonstrably holds the
// new name, so there is nothing to wait for — but its absence proves nothing and must never block.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  TERMINAL_STEP_STATES,
  approvalReadiness,
  isTerminalStepState,
  providerStepLabel,
  requiredStepsFor,
  viewOfStep,
  type ProviderStep,
} from "../nameChangeProviderSteps";

const step = (over: Partial<ProviderStep> & Pick<ProviderStep, "provider" | "state">): ProviderStep => ({
  requestId: 1,
  ...over,
});

describe("which partners a request actually needs", () => {
  it("needs nobody when the name is not changing", () => {
    // A date-of-birth correction: no partner holds a name that changes, so asking for a confirmation
    // would be asking for something that cannot exist.
    expect(requiredStepsFor({ nameIsChanging: false, hasWallet: true, hasCard: true })).toEqual([]);
  });

  it("needs the bank when the customer has an account", () => {
    expect(requiredStepsFor({ nameIsChanging: true, hasWallet: true, hasCard: false })).toEqual(["BANK"]);
  });

  it("needs the card issuer only for a customer who holds a card", () => {
    expect(requiredStepsFor({ nameIsChanging: true, hasWallet: true, hasCard: true })).toEqual([
      "BANK",
      "CARD",
    ]);
    expect(requiredStepsFor({ nameIsChanging: true, hasWallet: false, hasCard: true })).toEqual(["CARD"]);
  });
});

describe("what counts as an answer", () => {
  it("treats only the three settled outcomes as terminal", () => {
    expect([...TERMINAL_STEP_STATES].sort()).toEqual(
      ["CONFIRMED", "NOT_APPLICABLE", "REPLACEMENT_REQUIRED"].sort(),
    );
    expect(isTerminalStepState("REQUIRED")).toBe(false);
    expect(isTerminalStepState("SENT")).toBe(false);
  });

  it("names the partners by what they are, never by who they are", () => {
    // The customer never learns which institution issues the account number or the plastic, and an
    // audit row naming a vendor becomes wrong the day the vendor changes.
    expect(providerStepLabel("BANK")).toBe("Bank account name");
    expect(providerStepLabel("CARD")).toBe("Card name");
    for (const kind of ["BANK", "CARD"] as const) {
      expect(providerStepLabel(kind)).not.toMatch(/9PSB|Swerv/i);
    }
  });
});

describe("approval waits for every partner", () => {
  it("refuses while the bank has not answered", () => {
    const r = approvalReadiness({
      required: ["BANK"],
      steps: [step({ provider: "BANK", state: "SENT" })],
    });
    expect(r.ready).toBe(false);
    expect(r.waitingOn).toEqual(["Bank account name"]);
    expect(r.reason).toMatch(/holding a name nothing else agrees with/i);
  });

  it("refuses when nothing has been recorded at all", () => {
    // No row yet is the same as REQUIRED — approving would be approving on the customer's word.
    const r = approvalReadiness({ required: ["BANK"], steps: [] });
    expect(r.ready).toBe(false);
  });

  it("allows it once the bank's confirmation is recorded", () => {
    const r = approvalReadiness({
      required: ["BANK"],
      steps: [step({ provider: "BANK", state: "CONFIRMED" })],
    });
    expect(r.ready).toBe(true);
    expect(r.bankConfirmed).toBe(true);
  });

  it("needs nothing at all when no partner is involved", () => {
    const r = approvalReadiness({ required: [], steps: [] });
    expect(r.ready).toBe(true);
    expect(r.reason).toMatch(/No partner confirmation is needed/i);
  });

  it("waits on the card as well as the bank", () => {
    const r = approvalReadiness({
      required: ["BANK", "CARD"],
      steps: [step({ provider: "BANK", state: "CONFIRMED" }), step({ provider: "CARD", state: "SENT" })],
    });
    expect(r.ready).toBe(false);
    expect(r.waitingOn).toEqual(["Card name"]);
  });
});

describe("the live enquiry corroborates, it does not decide", () => {
  it("satisfies the bank step on its own when it agrees", () => {
    // The bank demonstrably holds the new name, so there is nothing left to wait for.
    const r = approvalReadiness({
      required: ["BANK"],
      steps: [step({ provider: "BANK", state: "REQUIRED" })],
      liveBankConfirmation: true,
    });
    expect(r.ready).toBe(true);
    expect(r.bankConfirmed).toBe(true);
  });

  it("does NOT block when it is unavailable but a confirmation is on record", () => {
    // The case the old design got wrong: an outage at the moment of approving stopped a request that
    // the bank had already completed.
    const r = approvalReadiness({
      required: ["BANK"],
      steps: [step({ provider: "BANK", state: "CONFIRMED" })],
      liveBankConfirmation: undefined,
    });
    expect(r.ready).toBe(true);
  });

  it("does not turn an absent enquiry into a confirmation", () => {
    const r = approvalReadiness({
      required: ["BANK"],
      steps: [step({ provider: "BANK", state: "REQUIRED" })],
      liveBankConfirmation: false,
    });
    expect(r.ready).toBe(false);
    expect(r.bankConfirmed).toBe(false);
  });
});

describe("a card that cannot be renamed is an answer, not a blocker", () => {
  it("lets approval proceed and flags that a replacement is needed", () => {
    /*
     * The issuer has no rename operation — the name is embossed when the card is made. That is a
     * RESULT, and the customer is told it plainly, so it must not hold the rest of the change hostage.
     */
    const r = approvalReadiness({
      required: ["BANK", "CARD"],
      steps: [
        step({ provider: "BANK", state: "CONFIRMED" }),
        step({ provider: "CARD", state: "REPLACEMENT_REQUIRED" }),
      ],
    });
    expect(r.ready).toBe(true);
    expect(r.cardReplacementRequired).toBe(true);
  });

  it("treats nothing-to-do as settled", () => {
    const r = approvalReadiness({
      required: ["BANK", "CARD"],
      steps: [
        step({ provider: "BANK", state: "CONFIRMED" }),
        step({ provider: "CARD", state: "NOT_APPLICABLE" }),
      ],
    });
    expect(r.ready).toBe(true);
    expect(r.cardReplacementRequired).toBe(false);
  });
});

describe("what the admin is shown for one step", () => {
  it("explains where it stands rather than printing a state name", () => {
    const view = viewOfStep(step({ provider: "BANK", state: "SENT", sentAt: new Date("2026-09-01") }));
    expect(view.terminal).toBe(false);
    expect(view.summary).toMatch(/Waiting for their written confirmation/i);
    expect(view.sentAt).toBe("2026-09-01T00:00:00.000Z");
  });

  it("says what a replacement-required card means", () => {
    const view = viewOfStep(step({ provider: "CARD", state: "REPLACEMENT_REQUIRED" }));
    expect(view.terminal).toBe(true);
    expect(view.summary).toMatch(/cannot be changed on the existing card/i);
    expect(view.summary).toMatch(/the customer is told so/i);
  });
});

describe("the review route enforces it", () => {
  const routes = readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8");
  const handler = (() => {
    const at = routes.indexOf('"/api/admin/profile-change-requests/:id/review"');
    const end = routes.indexOf('internalError(res, e, "Review failed")', at);
    return routes.slice(at, end);
  })();

  it("blocks an approval whose partners have not finished, and returns the request to the queue", () => {
    expect(handler).toContain("PROVIDER_STEPS_INCOMPLETE");
    expect(handler).toMatch(/status: "PENDING", reviewedBy: null/);
  });

  it("no longer has a free-text override for the provider check", () => {
    // The mechanism that made "confirmed" and "asserted" indistinguishable.
    expect(handler).not.toMatch(/overrideProviderCheck/);
    expect(handler).not.toMatch(/OVERRIDE_NEEDS_NOTE/);
    expect(handler).not.toMatch(/PROVIDER_NAME_NOT_UPDATED/);
  });

  it("treats an unreachable enquiry as an absence of corroboration, not a refusal", () => {
    expect(handler).toMatch(/providerCheck = null/);
    expect(handler).toMatch(/falling back to the recorded confirmation/i);
  });

  it("records the bank step automatically when the live enquiry proves it", () => {
    expect(handler).toContain("confirmBankStepFromLiveEnquiry");
  });

  it("records WHICH evidence the approval rested on", () => {
    // "A live enquiry saw the new name" and "a named person recorded their written confirmation" are
    // different evidence, and afterwards that is the only question worth asking.
    expect(handler).toMatch(/confirmationBasis/);
    expect(handler).toMatch(/LIVE_ENQUIRY/);
    expect(handler).toMatch(/RECORDED_CONFIRMATION/);
  });
});

describe("recording a confirmation demands to know where it came from", () => {
  const routes = readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8");
  const confirm = (() => {
    const at = routes.indexOf('/provider-steps/:provider/confirm"');
    const end = routes.indexOf('"/api/admin/users/:userId/wallet-name/refresh"', at);
    return routes.slice(at, end);
  })();

  it("refuses a bare click", () => {
    expect(confirm).toContain("CONFIRMATION_NEEDS_EVIDENCE");
  });

  it("only offers a replacement outcome for the card", () => {
    // There is no such thing as "the account number needs replacing" in this flow.
    expect(confirm).toMatch(/provider === "CARD"\s*\?\s*\["CONFIRMED", "REPLACEMENT_REQUIRED", "NOT_APPLICABLE"\]/);
  });

  it("is compliance-gated and audited", () => {
    expect(confirm).toContain("isComplianceAdminMiddleware");
    expect(confirm).toContain('"NAME_CHANGE_PROVIDER_STEP_CONFIRMED"');
  });
});
