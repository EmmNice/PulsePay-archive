/**
 * The reviewer must be able to see that tiers are sequential, before they act.
 *
 * Tier 3 was granted from the admin console on the strength of a proof of address alone. Nothing
 * consulted the bank, so production ended up with customers on tier 3 here while the bank had them
 * on tier 1 — the entire tier 2 verification skipped at the institution that actually holds the
 * money, and the limits attached to tier 3 resting on evidence nobody had checked.
 *
 * The server now refuses that. This file is about the half the server cannot fix: a reviewer who is
 * only told AFTER pressing Approve learns to reach straight for the override, which turns a control
 * into a formality.
 *
 * Asserted against the source, matching this package's idiom for structural properties — what
 * matters is which states exist and what they offer, not pixels.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ADMIN = readFileSync(join(__dirname, "..", "pages", "Admin.tsx"), "utf8");
/** Comments state the rule; only code can break it. */
const code = ADMIN.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

describe("the ordering is visible before the decision", () => {
  it("says tier 3 cannot be granted yet, from the row itself", () => {
    // `tier3Allowed` rides along on the queue row, so no extra request is needed to know.
    expect(code).toContain("t.tier3Allowed === false");
    expect(code).toContain("tier3Blocker");
    expect(ADMIN).toMatch(/Tier 3 cannot be granted yet/);
  });

  it("shows the bank's tier beside ours wherever tier 3 is approved", () => {
    expect(code).toContain("providerTier");
    expect(ADMIN).toMatch(/Tier at the bank/);
  });
});

describe("a refusal is a wait, not a rejection", () => {
  it("has its own state rather than a generic error toast", () => {
    expect(code).toContain('d?.code === "TIER_ORDER_NOT_MET"');
    expect(code).toContain("setOrderBlocked(");
    expect(ADMIN).toMatch(/kyc-order-blocked/);
  });

  it("tells the reviewer nothing was written and the application is still queued", () => {
    /*
     * Otherwise the natural reading of a red banner is "this customer has been rejected", and the
     * reviewer goes looking for a way to undo it.
     */
    expect(ADMIN).toMatch(/Nothing was written/);
    expect(ADMIN).toMatch(/stays in the queue/);
  });

  it("clears when a different applicant is selected", () => {
    // A message about the row they looked at two rows ago is worse than no message.
    const select = code.slice(code.indexOf("const handleSelect"));
    expect(select.slice(0, 400)).toContain("setOrderBlocked(null)");
  });
});

describe("the override is available but never casual", () => {
  it("is offered only from the refusal, not beside Approve", () => {
    /*
     * An override that sits permanently next to the normal action stops reading as exceptional.
     * This one is rendered inside the blocked state, directly under the reason it exists.
     */
    const blocked = code.slice(code.indexOf("{orderBlocked && ("));
    expect(blocked.slice(0, 1600)).toContain('handleReview("APPROVE", true)');
    expect(blocked.slice(0, 1600)).toContain("btn-kyc-override-order");
  });

  it("requires a reason client-side as well as server-side", () => {
    // So the reviewer is told before the round trip, rather than after it clears nothing.
    expect(code).toContain("overrideOrder && !rejectReason.trim()");
  });

  it("sends the override flag only when it was actually asked for", () => {
    /*
     * A flag sent unconditionally would bypass the gate on every approval, which is the one failure
     * mode that would make all of this decorative.
     */
    expect(code).toContain("...(overrideOrder ? { overrideTierOrder: true } : {})");
  });

  it("says plainly that it is recorded against the reviewer", () => {
    expect(ADMIN).toMatch(/recorded against you/);
  });
});
