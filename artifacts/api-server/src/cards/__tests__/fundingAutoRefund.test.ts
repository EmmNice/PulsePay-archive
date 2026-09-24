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
    const d = decideFundingAction({ ...base, matchedOnProviderIdentifier: false });
    expect(d.action).not.toBe("FLAG_FOR_REFUND");
    expect(d.financial).toBe(false);
    expect(d.autoRefundable).toBe(false);
  });

  it("does NOT auto-refund NOT_FOUND, even once it is old enough to flag", () => {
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
    expect(count).toBe(2);
  });
});
