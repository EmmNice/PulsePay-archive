import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  describesAcceptedNotConfirmed,
  intendedStatusAfter,
} from "../../payment/adapters/swerv/status.js";
import { cardStateLabel, cardStateOf } from "../status.js";

describe("telling an acknowledgement from a confirmation", () => {
  it("reads Swerv's freeze reply as accepted, not done", () => {
    expect(describesAcceptedNotConfirmed("Card frozen is processing")).toBe(true);
  });

  it("covers the rest of the queued vocabulary", () => {
    for (const message of [
      "Card unfreeze is processing",
      "Request queued",
      "The change is in progress",
      "submitted",
      "Your request is pending",
      "Scheduled",
    ]) {
      expect(describesAcceptedNotConfirmed(message), message).toBe(true);
    }
  });

  it("does not read a plain success as pending", () => {
    for (const message of ["Card frozen", "Card frozen successfully", "OK", "", null, undefined]) {
      expect(describesAcceptedNotConfirmed(message), String(message)).toBe(false);
    }
  });

  it("still reports the status that was ASKED for", () => {
    expect(intendedStatusAfter("freeze")).toBe("frozen");
    expect(intendedStatusAfter("unfreeze")).toBe("active");
  });
});

describe("the adapter passes the distinction on", () => {
  const adapter = readFileSync(
    join(__dirname, "..", "..", "payment", "adapters", "SwervAdapter.ts"),
    "utf8",
  ).replace(/\/\*[\s\S]*?\*\//g, "");

  it("marks an accepted instruction unconfirmed", () => {
    expect(adapter).toContain("describesAcceptedNotConfirmed(res?.message)");
    expect(adapter).toContain("confirmed: !accepted");
  });

  it("marks an already-in-that-state reply CONFIRMED", () => {
    expect(adapter).toMatch(/confirmed: true/);
  });
});

describe("the lifecycle does not settle what was only accepted", () => {
  const lifecycle = readFileSync(join(__dirname, "..", "lifecycle.ts"), "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );

  it("treats it as its own outcome, not as success", () => {
    expect(lifecycle).toContain('providerOutcome = acceptedOnly ? "ACCEPTED" : "SUCCESS"');
    expect(lifecycle).toContain('(result as { confirmed?: boolean }).confirmed === false');
  });

  it("leaves the card in its unusable pending status", () => {
    expect(lifecycle).toContain(
      'const settled = providerOutcome === "SUCCESS" || providerOutcome === "SKIPPED"',
    );
  });

  it("records it as PENDING rather than FAILED", () => {
    expect(lifecycle).toMatch(/providerOutcome === "ACCEPTED"\s*\?\s*"PENDING"/);
  });

  it("does not write a fictional error into the column an operator reads first", () => {
    expect(lifecycle).toContain("Issuer accepted but has not applied it yet");
  });

  it("rates it below a genuine failure, without hiding it", () => {
    expect(lifecycle).toMatch(/providerOutcome === "ACCEPTED" \? "low"/);
    expect(lifecycle).toContain("card_provider_sync_failed");
  });
});

describe("the label stops claiming an issuer-side freeze", () => {
  it("still refuses to treat a card mid-freeze as active", () => {
    expect(cardStateOf({ status: "freeze_pending", freezeReason: "CUSTOMER" })).toBe(
      "FROZEN_BY_CUSTOMER",
    );
  });

  it("names the transition instead of asserting the outcome", () => {
    expect(cardStateLabel("FROZEN_BY_CUSTOMER", "freeze_pending")).toBe("Freezing…");
    expect(cardStateLabel("FROZEN_BY_CUSTOMER", "unfreeze_pending")).toBe("Unfreezing…");
    expect(cardStateLabel("TERMINATED", "termination_pending")).toBe("Terminating…");
  });

  it("says just 'Frozen' for a settled freeze, whoever applied it", () => {
    expect(cardStateLabel("FROZEN_BY_CUSTOMER", "frozen")).toBe("Frozen");
    expect(cardStateLabel("FROZEN_BY_PULSEPAY", "frozen")).toBe("Frozen");
    expect(cardStateLabel("ACTIVE", "active")).toBe("Active");
    expect(cardStateLabel("TERMINATED", "terminated")).toBe("Terminated");
    expect(cardStateLabel("FROZEN_BY_CUSTOMER")).toBe("Frozen");
  });

  it("still names the TRANSITION while it is unconfirmed, which is the safety property", () => {
    expect(cardStateLabel("FROZEN_BY_CUSTOMER", "freeze_pending")).toBe("Freezing…");
    expect(cardStateLabel("ACTIVE", "unfreeze_pending")).toBe("Unfreezing…");
  });
});

describe("what the customer is told while it is unconfirmed", () => {
  const screen = readFileSync(
    join(__dirname, "..", "..", "..", "..", "pulsepay-mobile", "app", "card-detail.tsx"),
    "utf8",
  );

  it("names no supplier to the customer, anywhere on the screen", () => {
    for (const forbidden of [
      "card provider",
      "your provider",
      "the issuer",
      "their side",
      "Blocked in PulsePay",
      "Unblocked in PulsePay",
    ]) {
      const inCode = screen
        .replace(/\/\*[\s\S]*?\*\//g, " ")
        .replace(/^\s*\/\/.*$/gm, " ");
      expect(inCode, `customer-facing copy names a supplier: ${forbidden}`).not.toContain(forbidden);
    }
  });

  it("waits for confirmation rather than describing the wait", () => {
    expect(screen).toMatch(/waitForFreezeToSettle/);
    expect(screen, "the poll must re-read the server, not its own optimistic write").toMatch(
      /await refreshCard\(\)/,
    );
  });

  it("still OFFERS the action that cannot half-apply, as a control rather than a suggestion", () => {
    expect(screen).toMatch(/termination_pending/);
    expect(screen).toMatch(/Delete Card|Terminate/i);
    expect(screen, "and it is not suggested as the remedy for a slow freeze").not.toMatch(
      /delete it instead/i,
    );
  });
});
