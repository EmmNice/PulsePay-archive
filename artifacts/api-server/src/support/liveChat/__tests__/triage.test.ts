import { describe, expect, it } from "vitest";
import {
  applyKnowledge,
  collectFromCustomer,
  emptyTriage,
  escalationSnapshot,
  isBareHumanRequest,
  readyForStandardEscalation,
  redactSupportText,
  TriageValidationError,
} from "../triage.js";

describe("deterministic support collection", () => {
  it("recognises a bare human request without inventing issue details", () => {
    const state = collectFromCustomer(emptyTriage(), "Please let me speak to a human");
    expect(isBareHumanRequest("Please let me speak to a human")).toBe(true);
    expect(state).toMatchObject({ humanRequested: true, category: null, description: null });
    expect(readyForStandardEscalation(state)).toBe(false);
  });

  it("reuses transcript values while collecting only missing fields", () => {
    let state = collectFromCustomer(emptyTriage(), "My transfer is pending and the recipient has not received it");
    expect(state).toMatchObject({ category: "transfer", issueType: "money_not_received" });
    const originalDescription = state.description;

    state = collectFromCustomer(state, "reference unavailable");
    state = collectFromCustomer(state, "I already checked the recipient details");
    state = collectFromCustomer(state, "I want the transfer completed or the delay explained");

    expect(state.referenceDisposition).toBe("unavailable");
    expect(state.description).toContain(originalDescription);
    expect(state.expectedResolution).toContain("I want the transfer completed");
    expect(state.missingFields).toEqual([]);
    expect(readyForStandardEscalation(state)).toBe(true);
  });

  it("requires expected resolution as part of the standard handover record", () => {
    let state = collectFromCustomer(emptyTriage(), "My card is declined when I try to pay");
    state = collectFromCustomer(state, "not applicable for the reference");
    state = collectFromCustomer(state, "I already restarted and retried");
    expect(state.missingFields).toEqual(["expected_resolution"]);
    expect(() => escalationSnapshot(state)).toThrowError(TriageValidationError);
  });

  it("records explicit unavailable and not-applicable references distinctly", () => {
    expect(collectFromCustomer(emptyTriage(), "I cannot find the transaction reference").referenceDisposition)
      .toBe("unavailable");
    expect(collectFromCustomer(emptyTriage(), "The reference is not applicable").referenceDisposition)
      .toBe("not_applicable");
  });

  it("marks fraud and account compromise urgent with missing fields explicit", () => {
    const state = collectFromCustomer(emptyTriage(), "My account was hacked and this transfer is not mine");
    const snapshot = escalationSnapshot(state);
    expect(state).toMatchObject({ urgent: true, priority: "URGENT", category: "security" });
    expect(snapshot).toMatchObject({ priority: "URGENT", referenceDisposition: "unknown" });
    expect(snapshot.missingInformation).toContain("reference");
    expect(snapshot.missingInformation).toContain("expected_resolution");
  });

  it("does not mistake an ordinary delivery failure for unauthorised activity", () => {
    const state = collectFromCustomer(emptyTriage(), "The transfer didn't make it to the recipient");
    expect(state.urgent).toBe(false);
    expect(state.category).toBe("transfer");
  });

  it("preserves support meanings of PIN and electricity token while redacting actual values", () => {
    expect(collectFromCustomer(emptyTriage(), "My PIN is locked")).toMatchObject({
      category: "security",
      issueType: "pin_locked",
    });
    expect(collectFromCustomer(emptyTriage(), "My electricity token is missing")).toMatchObject({
      category: "payment",
      description: expect.stringContaining("electricity token is missing"),
    });
  });

  it("allows an unsupported valid topic to use the taxonomy's other category", () => {
    const state = collectFromCustomer(emptyTriage(), "Something else");
    expect(state).toMatchObject({ category: "other", description: "Something else" });
  });

  it("retains KB/no-KB context without treating model claims as verified", () => {
    const match = applyKnowledge(emptyTriage(), [{
      id: 7,
      question: "Why is my card declined?",
      answer: "Freeze and unfreeze the card once, then retry.",
      category: "card",
    }]);
    expect(match).toMatchObject({ category: "card", noVerifiedKnowledge: false });
    expect(match.verifiedKnowledge).toHaveLength(1);

    const noMatch = applyKnowledge(emptyTriage(), []);
    expect(noMatch.noVerifiedKnowledge).toBe(true);
    expect(noMatch.missingFields).not.toContain("troubleshooting");
  });
});

describe("support data minimisation", () => {
  it("redacts credentials before transcript or triage persistence", () => {
    const raw = "PIN is 1234, OTP: 654321, password hunter2, token abc123def, CVV 999, card 4111111111111111";
    const safe = redactSupportText(raw);
    for (const secret of ["1234", "654321", "hunter2", "abc123def", "999", "4111111111111111"]) {
      expect(safe).not.toContain(secret);
    }

    const state = collectFromCustomer(emptyTriage(), `My card is blocked. ${raw}`);
    expect(JSON.stringify(state)).not.toMatch(/1234|654321|hunter2|abc123def|4111111111111111/);
  });

  it("leaves ordinary instructions about passwords and PINs readable", () => {
    const reply = "On the sign-in screen, tap Reset password and follow the code sent to your email. Your PIN for transfers stays the same.";
    expect(redactSupportText(reply)).toBe(reply);
    expect(redactSupportText("my password is hunter2")).not.toContain("hunter2");
    expect(redactSupportText("password: secret")).not.toContain("secret");
  });

  it("keeps paragraph breaks", () => {
    expect(redactSupportText("Sure.\n\nWhat is the reference?")).toBe("Sure.\n\nWhat is the reference?");
    expect(redactSupportText("a   b\n\n\n\nc")).toBe("a b\n\nc");
  });

  it("rejects fabricated or invalid categories at escalation validation", () => {
    expect(() => escalationSnapshot({
      ...emptyTriage(),
      category: "made-up",
      referenceDisposition: "unavailable",
      description: "A sufficiently clear issue",
      expectedResolution: "A clear resolution",
      troubleshooting: ["Already retried"],
      handoverReason: "Test",
    })).toThrowError(TriageValidationError);
  });
});

describe("what the agent can read", () => {
  it("keeps account numbers, phone numbers and references the customer gives", () => {
    const raw = "I sent 5000 to account 0123456789 (GTBank), my phone is 08031234567, ref PP-XFER-123456789012";
    expect(redactSupportText(raw)).toBe(raw);
  });

  it("still hides a full card number, keeping the last four", () => {
    expect(redactSupportText("card 4111 1111 1111 1111 was charged")).toBe("card [card ending 1111] was charged");
  });
});
