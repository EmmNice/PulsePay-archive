// Provider confirmation first, PulsePay approval second.
//
// For a name change the bank and the card issuer each confirm their part, and only then may staff
// approve. Approving applies the change to everything PulsePay owns.
// Each confirmation is recorded rather than looked up at approval time, so an outage or a bank that
// confirms by email does not block the request. The live bank enquiry can satisfy the bank step on
// its own, but a failed enquiry proves nothing and must never block.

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
    // A date-of-birth correction changes no name a partner holds, so no confirmation is required.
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
    // The customer never learns which institution is behind each step, and an audit row naming a vendor
    // goes stale when the vendor changes.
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
    // No row yet counts as REQUIRED, otherwise approval would rest on the customer's word.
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
    // An outage at approval time must not stop a request the bank has already completed.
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
     * The issuer has no rename operation; the name is embossed when the card is made. That is a result
     * the customer is told plainly, so it must not hold up the rest of the change.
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
    // A free-text override made "confirmed" and "asserted" indistinguishable.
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
    // "A live enquiry saw the new name" and "a named person recorded written confirmation" are
    // different evidence and must be recorded as such.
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
