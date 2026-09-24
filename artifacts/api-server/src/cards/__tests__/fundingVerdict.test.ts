import { describe, it, expect } from "vitest";

import {
  classifyProviderFundingRecord,
  decideFundingAction,
  type FundingDecisionInput,
  type ProviderFundingVerdict,
} from "../fundingVerdict";

const input = (over: Partial<FundingDecisionInput> = {}): FundingDecisionInput => ({
  verdict: "PROCESSING",
  ageMinutes: 5,
  slaMinutes: 60,
  notFoundGraceMinutes: 15,
  matchedOnProviderIdentifier: true,
  ...over,
});

describe("silence never moves money", () => {
  const NON_VERDICTS: ProviderFundingVerdict[] = ["PROCESSING", "NETWORK_ERROR", "UNKNOWN"];

  it("never authorises a financial action for a non-verdict, at any age", () => {
    for (const verdict of NON_VERDICTS) {
      for (const ageMinutes of [0, 1, 59, 60, 600, 10_000]) {
        const decision = decideFundingAction(input({ verdict, ageMinutes }));
        expect(decision.financial, `${verdict} at ${ageMinutes}m`).toBe(false);
        expect(["RETRY", "ESCALATE"], `${verdict} at ${ageMinutes}m`).toContain(decision.action);
      }
    }
  });

  it("escalates a non-verdict once it outlives the SLA, rather than acting on it", () => {
    for (const verdict of NON_VERDICTS) {
      expect(decideFundingAction(input({ verdict, ageMinutes: 61 })).action).toBe("ESCALATE");
      expect(decideFundingAction(input({ verdict, ageMinutes: 10 })).action).toBe("RETRY");
    }
  });

  it("does not refund a PROCESSING funding just because it is very old", () => {
    const decision = decideFundingAction(input({ verdict: "PROCESSING", ageMinutes: 60 * 24 * 7 }));
    expect(decision.action).toBe("ESCALATE");
    expect(decision.financial).toBe(false);
  });
});

describe("a stated verdict, matched on the provider's identifier", () => {
  it("settles a confirmed funding without moving money", () => {
    const decision = decideFundingAction(input({ verdict: "SUCCESS" }));
    expect(decision.action).toBe("SETTLE_SUCCESS");
    expect(decision.financial).toBe(false);
  });

  it("queues a refund for a funding the issuer says FAILED", () => {
    const decision = decideFundingAction(input({ verdict: "FAILED" }));
    expect(decision.action).toBe("FLAG_FOR_REFUND");
    expect(decision.financial).toBe(true);
    expect(decision.reason).toMatch(/FAILED/);
  });
});

describe("NOT_FOUND — absence becomes evidence only with age", () => {
  it("waits while the funding is younger than the grace period", () => {
    const decision = decideFundingAction(input({ verdict: "NOT_FOUND", ageMinutes: 2 }));
    expect(decision.action).toBe("RETRY");
    expect(decision.financial).toBe(false);
  });

  it("treats absence past the grace period as proof it never arrived", () => {
    const decision = decideFundingAction(input({ verdict: "NOT_FOUND", ageMinutes: 20 }));
    expect(decision.action).toBe("FLAG_FOR_REFUND");
    expect(decision.financial).toBe(true);
    expect(decision.reason).toMatch(/no record/);
  });

  it("uses the grace period boundary inclusively, and does not act one minute before it", () => {
    expect(decideFundingAction(input({ verdict: "NOT_FOUND", ageMinutes: 15 })).action).toBe("FLAG_FOR_REFUND");
    expect(decideFundingAction(input({ verdict: "NOT_FOUND", ageMinutes: 14.9 })).action).toBe("RETRY");
  });
});

describe("a match on amount and time is not a match", () => {
  it("refuses to settle a SUCCESS that was not identified", () => {
    const decision = decideFundingAction(input({ verdict: "SUCCESS", matchedOnProviderIdentifier: false }));
    expect(decision.action).toBe("RETRY");
    expect(decision.financial).toBe(false);
    expect(decision.reason).toMatch(/identifier/);
  });

  it("refuses to refund a FAILED that was not identified", () => {
    const decision = decideFundingAction(input({ verdict: "FAILED", matchedOnProviderIdentifier: false }));
    expect(decision.action).toBe("RETRY");
    expect(decision.financial).toBe(false);
  });

  it("escalates an unidentified verdict once it outlives the SLA", () => {
    for (const verdict of ["SUCCESS", "FAILED"] as ProviderFundingVerdict[]) {
      const decision = decideFundingAction(
        input({ verdict, matchedOnProviderIdentifier: false, ageMinutes: 120 }),
      );
      expect(decision.action).toBe("ESCALATE");
      expect(decision.financial).toBe(false);
    }
  });
});

describe("reading the provider's own record", () => {
  it("treats a missing record as NOT_FOUND, not as a failure", () => {
    expect(classifyProviderFundingRecord(null)).toBe("NOT_FOUND");
  });

  it("maps only definitive completed/success/settled wording to SUCCESS", () => {
    for (const status of ["COMPLETED", "completed", "SUCCESS", "SUCCESSFUL", "SETTLED"]) {
      expect(classifyProviderFundingRecord({ status }), status).toBe("SUCCESS");
    }
  });

  it("maps the issuer's terminal failures to FAILED", () => {
    for (const status of ["FAILED", "DECLINED", "REVERSED", "CANCELLED"]) {
      expect(classifyProviderFundingRecord({ status }), status).toBe("FAILED");
    }
  });

  it("keeps authorisation and in-progress funding states unresolved", () => {
    for (const status of ["APPROVED", "AUTHORIZED", "PENDING", "PROCESSING"]) {
      expect(classifyProviderFundingRecord({ status }), status).toBe("PROCESSING");
    }
  });

  it("refuses to guess at a status it does not recognise", () => {
    expect(classifyProviderFundingRecord({ status: "SOMETHING_NEW" })).toBe("UNKNOWN");
    expect(classifyProviderFundingRecord({ status: "" })).toBe("UNKNOWN");
    expect(classifyProviderFundingRecord({})).toBe("UNKNOWN");
  });
});
