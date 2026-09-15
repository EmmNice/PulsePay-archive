/**
 * AUTO-REFUNDING A DETERMINISTICALLY-FAILED CARD FUNDING.
 * ═════════════════════════════════════════════════════════════════════════════════════
 *
 * A real customer was ₦2,500 out of pocket for two hours. Two card fundings failed at the issuer,
 * were correctly flagged `REFUND_REQUIRED`, and raised critical alerts — then sat there, because
 * returning the money required an approval nobody was watching for. The control worked exactly as
 * designed and the customer still lost access to their money.
 *
 * The fix narrows the approval gate to where it earns its keep. Two claims are under test, and the
 * second matters more than the first:
 *
 *  1. **The strongest evidence refunds itself.** An issuer that positively identified a transaction
 *     and answered FAILED has said everything a human could; the money goes back automatically.
 *
 *  2. **Nothing weaker does.** `NOT_FOUND` (an absence, which can also mean we asked with the wrong
 *     key), an amount-and-time match, `PROCESSING`, `NETWORK_ERROR` and `UNKNOWN` must all still
 *     wait for a person. A refund on any of those risks returning money that was in fact delivered
 *     — the one failure worse than paying late.
 */
import { describe, it, expect } from "vitest";

import { decideFundingAction, type FundingDecisionInput } from "../fundingVerdict";

const base: FundingDecisionInput = {
  verdict: "FAILED",
  ageMinutes: 10,
  slaMinutes: 60,
  notFoundGraceMinutes: 15,
  matchedOnProviderIdentifier: true,
};

describe("what may be refunded without a human", () => {
  it("auto-refunds an explicit issuer FAILED matched on the issuer's own identifier", () => {
    const d = decideFundingAction(base);
    expect(d.action).toBe("FLAG_FOR_REFUND");
    expect(d.financial).toBe(true);
    expect(d.autoRefundable).toBe(true);
    expect(d.reason).toMatch(/states this funding FAILED/i);
  });

  it("does NOT auto-refund a FAILED matched only on amount and time", () => {
    /*
     * Two ₦2,000 fundings a minute apart are indistinguishable that way, so this is a guess with
     * arithmetic in it. It is downgraded to RETRY/ESCALATE and carries no financial licence at all.
     */
    const d = decideFundingAction({ ...base, matchedOnProviderIdentifier: false });
    expect(d.action).not.toBe("FLAG_FOR_REFUND");
    expect(d.financial).toBe(false);
    expect(d.autoRefundable).toBe(false);
  });

  it("does NOT auto-refund NOT_FOUND, even once it is old enough to flag", () => {
    /*
     * The deliberate line. Absence is evidence enough to raise the obligation, but not to return
     * the money unattended: "no record" can also mean the lookup key was wrong, or that the funding
     * landed under an identifier we never learned.
     */
    const d = decideFundingAction({ ...base, verdict: "NOT_FOUND", ageMinutes: 120 });
    expect(d.action).toBe("FLAG_FOR_REFUND");
    expect(d.financial).toBe(true);
    expect(d.autoRefundable).toBe(false);
  });

  it("does NOT auto-refund a NOT_FOUND still inside the grace window", () => {
    const d = decideFundingAction({ ...base, verdict: "NOT_FOUND", ageMinutes: 5 });
    expect(d.action).toBe("RETRY");
    expect(d.autoRefundable).toBe(false);
  });

  it("never auto-refunds an indeterminate verdict, before or after the SLA", () => {
    for (const verdict of ["PROCESSING", "NETWORK_ERROR", "UNKNOWN"] as const) {
      for (const ageMinutes of [10, 600]) {
        const d = decideFundingAction({ ...base, verdict, ageMinutes });
        expect(d.autoRefundable, `${verdict} @ ${ageMinutes}m`).toBe(false);
        expect(d.financial, `${verdict} @ ${ageMinutes}m`).toBe(false);
        expect(["RETRY", "ESCALATE"]).toContain(d.action);
      }
    }
  });

  it("never auto-refunds a SUCCESS", () => {
    const d = decideFundingAction({ ...base, verdict: "SUCCESS" });
    expect(d.action).toBe("SETTLE_SUCCESS");
    expect(d.autoRefundable).toBe(false);
  });
});

describe("the invariant that keeps this safe", () => {
  it("autoRefundable is NEVER true where financial is false", () => {
    /*
     * The load-bearing rule. `financial: false` means "this decision moves no customer money";
     * an auto-refund that fired from one would be money moving on a decision that disclaimed it.
     * Swept across the whole input space rather than asserted per branch, so a future verdict added
     * to the enum cannot quietly violate it.
     */
    const verdicts = ["SUCCESS", "FAILED", "PROCESSING", "NOT_FOUND", "NETWORK_ERROR", "UNKNOWN"] as const;
    for (const verdict of verdicts) {
      for (const matchedOnProviderIdentifier of [true, false]) {
        for (const ageMinutes of [0, 5, 16, 59, 60, 600]) {
          const d = decideFundingAction({ ...base, verdict, matchedOnProviderIdentifier, ageMinutes });
          if (!d.financial) {
            expect(
              d.autoRefundable,
              `${verdict} matched=${matchedOnProviderIdentifier} age=${ageMinutes}`,
            ).toBe(false);
          }
          if (d.autoRefundable) {
            // The converse, stated explicitly: only ONE shape may ever authorise this.
            expect(verdict).toBe("FAILED");
            expect(matchedOnProviderIdentifier).toBe(true);
            expect(d.action).toBe("FLAG_FOR_REFUND");
          }
        }
      }
    }
  });

  it("exactly one verdict shape in the whole space is auto-refundable", () => {
    const verdicts = ["SUCCESS", "FAILED", "PROCESSING", "NOT_FOUND", "NETWORK_ERROR", "UNKNOWN"] as const;
    let count = 0;
    for (const verdict of verdicts) {
      for (const matchedOnProviderIdentifier of [true, false]) {
        for (const ageMinutes of [10, 600]) {
          if (decideFundingAction({ ...base, verdict, matchedOnProviderIdentifier, ageMinutes }).autoRefundable) {
            count += 1;
          }
        }
      }
    }
    // FAILED + identifier match, at both ages tested — and nothing else.
    expect(count).toBe(2);
  });
});
