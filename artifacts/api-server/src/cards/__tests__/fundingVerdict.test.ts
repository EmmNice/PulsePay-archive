/**
 * Card funding reconciliation — the rules that decide whether a customer gets money back.
 *
 * ## The rule the whole file is built around
 *
 * **A financial action requires a stated provider verdict, matched on the provider's own
 * identifier. Silence is not a verdict, and a guess is not a match.**
 *
 * This is the mistake the bill reconcilers made and `migrate_reconciliation.ts` documents: after
 * thirty minutes, a `processing` row the provider would not confirm was refunded on the
 * assumption that nothing had happened. A 9PSB vend takes up to 45 seconds and succeeds, so the
 * assumption was false often enough to matter, and the customer kept the airtime AND got their
 * money back.
 *
 * The first `describe` below is therefore an exhaustive assertion rather than a set of examples:
 * for every verdict that is not a stated outcome, at every age, no decision may carry
 * `financial: true`. It is the one test in this file that must never be relaxed.
 */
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
    /*
     * Stated explicitly because it is the exact instruction, and because "it has been a day,
     * surely it failed" is the reasoning that produced the bill-refund defect.
     */
    const decision = decideFundingAction(input({ verdict: "PROCESSING", ageMinutes: 60 * 24 * 7 }));
    expect(decision.action).toBe("ESCALATE");
    expect(decision.financial).toBe(false);
  });
});

describe("a stated verdict, matched on the provider's identifier", () => {
  it("settles a confirmed funding without moving money", () => {
    /*
     * `SETTLE_SUCCESS` is not financial: the issuer applied the funding, and the card's balance
     * comes from the issuer's own figure via `card.updated` / `card_balance`. Crediting here
     * would be the double count `swervWebhook` was fixed to stop doing.
     */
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
    /*
     * A transaction seconds old that the provider has no record of is indistinguishable from
     * one they have not finished writing. Refunding there is refunding on a race.
     */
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
  /*
   * Two ₦2,000 fundings a minute apart are indistinguishable by amount and window. So a verdict
   * reached that way is downgraded however confident it looks — in BOTH directions, because
   * settling the wrong record hides a real debt just as surely as refunding the wrong one
   * creates a false one.
   */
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
    /*
     * UNKNOWN carries no financial authority, so an unrecognised status is safe by
     * construction. Mapping it to FAILED "because it is not a success" is how a provider's new
     * status string becomes a wave of refunds.
     */
    expect(classifyProviderFundingRecord({ status: "SOMETHING_NEW" })).toBe("UNKNOWN");
    expect(classifyProviderFundingRecord({ status: "" })).toBe("UNKNOWN");
    expect(classifyProviderFundingRecord({})).toBe("UNKNOWN");
  });
});
