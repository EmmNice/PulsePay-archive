/**
 * A freeze PulsePay has not had confirmed must not be shown as a freeze.
 * ─────────────────────────────────────────────────────────────────────────────
 * Asked to prove the freeze cycle end to end, I ran it against the live provider. Two of the three
 * cases passed. This is the one that did not, and it was not a test problem:
 *
 *     POST /cards/{id}/freeze  →  { "message": "Card frozen is processing" }
 *     GET  /cards/{id}  +68s   →  { "freeze": false, "status": "ACTIVE" }
 *
 * The instruction was accepted and never applied. PulsePay had already written
 * `status: frozen, syncStatus: CONFIRMED` on the strength of the word "processing", so the card face
 * said "Frozen by you" while the issuer would still authorise a payment on it.
 *
 * That is the most dangerous thing this product can get wrong. A customer who freezes a card believes
 * they have stopped it and STOPS LOOKING for the problem — they do not call, they do not terminate it,
 * they wait. Every other failure here costs a retry; this one costs money and the customer's trust
 * that the button means anything.
 *
 * The state machine already modelled "asked, not yet confirmed": a `*_pending` status, unusable, that
 * the reconciler settles from the provider's own state. It simply had no way to be told, because the
 * adapter reported an acknowledgement and a confirmation identically.
 */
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
    // The message from the live provider, verbatim.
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
    /*
     * The cost asymmetry decides the default here: reading a confirmation as pending costs one
     * reconciliation pass, and reading an acknowledgement as a confirmation is the bug above. So the
     * queued vocabulary is broad and everything else is left alone.
     */
    for (const message of ["Card frozen", "Card frozen successfully", "OK", "", null, undefined]) {
      expect(describesAcceptedNotConfirmed(message), String(message)).toBe(false);
    }
  });

  it("still reports the status that was ASKED for", () => {
    // The intent is not in doubt — only whether the issuer has acted on it yet.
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
    // The provider is not promising to act there; it is stating the card is already like that. The
    // two must not collapse — one settles the card, the other has to leave it pending.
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
    // `settled` is what writes the target status; ACCEPTED must not reach it.
    expect(lifecycle).toContain(
      'const settled = providerOutcome === "SUCCESS" || providerOutcome === "SKIPPED"',
    );
  });

  it("records it as PENDING rather than FAILED", () => {
    /*
     * Two reasons. A working provider must not be put on a failure backoff, and an operator reading
     * the row has to be able to tell "the issuer has not got round to it" from "the issuer refused" —
     * those need different responses.
     */
    expect(lifecycle).toMatch(/providerOutcome === "ACCEPTED"\s*\?\s*"PENDING"/);
  });

  it("does not write a fictional error into the column an operator reads first", () => {
    expect(lifecycle).toContain("Issuer accepted but has not applied it yet");
  });

  it("rates it below a genuine failure, without hiding it", () => {
    /*
     * An async provider is normal; rating it `critical` would bury real failures under routine
     * traffic, which is how an alert stops being read. It is still recorded, because "accepted" that
     * never becomes "applied" IS the case where a customer believes a compromised card is stopped.
     */
    expect(lifecycle).toMatch(/providerOutcome === "ACCEPTED" \? "low"/);
    expect(lifecycle).toContain("card_provider_sync_failed");
  });
});

describe("the label stops claiming an issuer-side freeze", () => {
  /*
   * The state stays coarse on purpose — `freeze_pending` reports as frozen so nothing treats the card
   * as spendable. That is right for gating and wrong for a label: a card in `freeze_pending` is one
   * PulsePay has blocked ITSELF while the issuer has applied nothing, and "Frozen by you" tells a
   * customer their compromised card is stopped at the network when it is not.
   */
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
    /*
     * This asserted "Frozen by you" for `FROZEN_BY_CUSTOMER`. The badge sits over the customer's
     * own balance, and the distinction it was drawing — who froze the card — is something the
     * cardholder already knows, because they tapped the button. On the card face it read as an
     * accusation, and it was reported as such.
     *
     * Both frozen states now read "Frozen", so the badge no longer discloses which side acted.
     * Nothing branches on this string: the STATE drives every gate, and the state is unchanged.
     */
    expect(cardStateLabel("FROZEN_BY_CUSTOMER", "frozen")).toBe("Frozen");
    expect(cardStateLabel("FROZEN_BY_PULSEPAY", "frozen")).toBe("Frozen");
    expect(cardStateLabel("ACTIVE", "active")).toBe("Active");
    expect(cardStateLabel("TERMINATED", "terminated")).toBe("Terminated");
    expect(cardStateLabel("FROZEN_BY_CUSTOMER")).toBe("Frozen");
  });

  it("still names the TRANSITION while it is unconfirmed, which is the safety property", () => {
    /*
     * The one label that must never be softened. A card in `freeze_pending` is blocked by PulsePay
     * and not yet by the network, so calling it "Frozen" would tell someone their compromised card
     * is stopped when it is not.
     */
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
    /*
     * ── WHAT THIS ASSERTION USED TO DEMAND ────────────────────────────────────
     *
     * It required the screen to contain "a payment could still go through" and
     * "waiting for your card provider to confirm" — a modal explaining that PulsePay had blocked
     * the card but the network had not. Every word was true. It was reported as unacceptable twice,
     * the second time as "remove anything that shows us like third party … that long talk".
     *
     * Both demands are dropped, and the property each defended is now met differently:
     *
     *   · the RISK is held by the state, not by prose. `freeze_pending` keeps the card unusable
     *     through PulsePay and labels itself "Freezing…", so a customer who dismissed a modal
     *     without reading is protected identically to one who read it.
     *   · the DELAY is waited out. The screen polls for a few seconds and shows the settled state;
     *     there is no half-state to narrate in the common case.
     *
     * What is asserted instead is the stronger rule: no supplier is named to a cardholder at all.
     */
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
    /*
     * This required the freeze dialog to contain "delete it instead". The option is still there —
     * as a button in card settings, which is where an irreversible action belongs. Recommending it
     * inside a modal about a delay of unknown length pointed someone worried about a compromised
     * card at the one step they cannot undo.
     */
    expect(screen).toMatch(/termination_pending/);
    expect(screen).toMatch(/Delete Card|Terminate/i);
    expect(screen, "and it is not suggested as the remedy for a slow freeze").not.toMatch(
      /delete it instead/i,
    );
  });
});
