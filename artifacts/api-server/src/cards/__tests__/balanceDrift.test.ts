/**
 * CARD_BALANCE_DRIFT — the comparison that would have caught the September incident.
 *
 * ## The incident, as a test fixture
 *
 * On 2026-09-09 a naira card displayed ₦3,000 while Swerv held ₦1, and PulsePay's own card
 * ledger implied ₦2,999. Three figures, three different values, and nothing compared them. The
 * first case below is those exact numbers.
 *
 * The ₦1 gap between the stored figure and the ledger is not noise — it is the fingerprint of
 * the creation minimum being counted twice, once by `createVirtualCard` and again by the
 * FUNDING webhook. A detector that compared only against the issuer would have found the big
 * problem and missed that one, which is why there are three sources here and not two.
 *
 * ## What these tests are really protecting
 *
 * Two failure modes, in opposite directions:
 *
 *   - **Missing a real drift.** The reason the incident ran for two days.
 *   - **Reporting drift that is not real.** Worse than it sounds: a detector that fires on
 *     float dust, or on every card that has ever paid a fee, produces an alert channel people
 *     learn to ignore — and then the real finding arrives into a muted room.
 */
import { describe, it, expect } from "vitest";

import { classifyCardBalanceDrift, type CardBalanceSnapshot } from "../balanceDrift";

const snapshot = (over: Partial<CardBalanceSnapshot> = {}): CardBalanceSnapshot => ({
  providerBalance: 10,
  storedBalance: 10,
  ledgerBalance: 10,
  pendingWithdrawalAmount: 0,
  feeTotal: 0,
  currency: "USD",
  ...over,
});

describe("the incident this exists for", () => {
  it("catches the NGN card: issuer ₦1, stored ₦3,000, ledger ₦2,999", () => {
    const verdict = classifyCardBalanceDrift(
      snapshot({ providerBalance: 1, storedBalance: 3000, ledgerBalance: 2999, currency: "NGN" }),
    );

    expect(verdict.drifted).toBe(true);
    if (!verdict.drifted) throw new Error("expected drift");
    /*
     * BOTH findings, not just the loud one. The issuer disagreement is the money; the
     * ledger disagreement is the double count that explains the odd ₦1.
     */
    expect(verdict.kinds).toContain("STORED_ABOVE_PROVIDER");
    expect(verdict.kinds).toContain("LEDGER_DISAGREES_WITH_STORED");
    expect(verdict.storedMinusProvider).toBe(2999);
    expect(verdict.storedMinusLedger).toBe(1);
    expect(verdict.ledgerMinusProvider).toBe(2998);
  });

  it("calls it critical, because a withdrawal is validated against the stored figure", () => {
    /*
     * `cards/withdrawal.ts` debits `virtual_cards.balance` under a `balance >= amount` guard.
     * A stored figure above the issuer's is therefore spendable value PulsePay does not have —
     * it is the state in which real naira is paid out against a balance that never existed.
     */
    const verdict = classifyCardBalanceDrift(snapshot({ providerBalance: 1, storedBalance: 3000, ledgerBalance: 3000 }));
    if (!verdict.drifted) throw new Error("expected drift");
    expect(verdict.severity).toBe("critical");
  });

  it("calls the opposite direction high, not critical", () => {
    // The customer is under-served and no PulsePay money is at risk. Still a defect.
    const verdict = classifyCardBalanceDrift(snapshot({ providerBalance: 50, storedBalance: 10, ledgerBalance: 10 }));
    if (!verdict.drifted) throw new Error("expected drift");
    expect(verdict.kinds).toEqual(["STORED_BELOW_PROVIDER"]);
    expect(verdict.severity).toBe("high");
  });

  it("finds a purely internal disagreement even when the issuer agrees with the stored figure", () => {
    /*
     * The double count in isolation: our two records disagree while the issuer happens to
     * match one of them. Comparing only against the provider would report this card as clean.
     */
    const verdict = classifyCardBalanceDrift(snapshot({ providerBalance: 10, storedBalance: 10, ledgerBalance: 9 }));
    if (!verdict.drifted) throw new Error("expected drift");
    expect(verdict.kinds).toEqual(["LEDGER_DISAGREES_WITH_STORED"]);
    expect(verdict.severity).toBe("high");
  });
});

describe("what must NOT be reported as drift", () => {
  it("agrees when all three match", () => {
    expect(classifyCardBalanceDrift(snapshot())).toEqual({ drifted: false, reason: "AGREES" });
  });

  it("tolerates the issuer's floating-point dust", () => {
    /*
     * `3.9299999999999997` is a real value from the webhook inbox, not a contrived one. A float
     * comparison would call this a financial discrepancy and every real finding would then
     * arrive in a channel full of them.
     */
    const verdict = classifyCardBalanceDrift(
      snapshot({ providerBalance: 3.9299999999999997, storedBalance: 3.93, ledgerBalance: 3.93 }),
    );
    expect(verdict).toEqual({ drifted: false, reason: "AGREES" });
  });

  it("does NOT treat an unreadable provider as agreement", () => {
    /*
     * The mirror of the readiness bug that let a sandbox deployment report itself configured:
     * a failed read must never look like a clean result. It also must not look like drift, or
     * a provider outage would raise a critical alert on every card at once.
     */
    expect(classifyCardBalanceDrift(snapshot({ providerBalance: null }))).toEqual({
      drifted: false,
      reason: "PROVIDER_UNREADABLE",
    });
  });

  it("explains away a gap that is exactly an authorised, unsettled withdrawal", () => {
    /*
     * PulsePay debits the stored balance when it authorises; the issuer debits when it settles.
     * In that window the issuer legitimately reports more than we do, by exactly the authorised
     * amount, and both sides are correct.
     */
    const verdict = classifyCardBalanceDrift(
      snapshot({ providerBalance: 10, storedBalance: 9, ledgerBalance: 9, pendingWithdrawalAmount: 1 }),
    );
    expect(verdict).toEqual({ drifted: false, reason: "IN_FLIGHT_EXPLAINS_IT" });
  });

  it("does not let an in-flight withdrawal excuse a gap of a different size", () => {
    /*
     * The dangerous version of the rule above. "Within the pending amount" would swallow a real
     * shortfall that happened to be smaller than a withdrawal in flight, so the match is exact.
     */
    const verdict = classifyCardBalanceDrift(
      snapshot({ providerBalance: 10, storedBalance: 5, ledgerBalance: 5, pendingWithdrawalAmount: 1 }),
    );
    expect(verdict.drifted).toBe(true);
  });

  it("does not let an in-flight withdrawal excuse a gap in the OTHER direction", () => {
    // Stored ABOVE the issuer is never explained by a withdrawal we have already deducted.
    const verdict = classifyCardBalanceDrift(
      snapshot({ providerBalance: 9, storedBalance: 10, ledgerBalance: 10, pendingWithdrawalAmount: 1 }),
    );
    expect(verdict.drifted).toBe(true);
    if (!verdict.drifted) throw new Error("expected drift");
    expect(verdict.kinds).toContain("STORED_ABOVE_PROVIDER");
  });

  it("does not manufacture drift from fee rows", () => {
    /*
     * Fees are excluded from the derived figure because this schema does not record which side
     * funded each one — the NGN issuance fee was charged to the wallet, the USD maintenance fee
     * to the card. Folding them in made the derived figure ₦499 for a card whose real movement
     * history is ₦2,999, which would flag every card that has ever paid a fee.
     */
    const verdict = classifyCardBalanceDrift(snapshot({ feeTotal: -2500 }));
    expect(verdict).toEqual({ drifted: false, reason: "AGREES" });
  });

  it("reports a zero-balance card as agreeing rather than as unreadable", () => {
    // 0 is a real balance. Only `null` means "we could not ask".
    expect(
      classifyCardBalanceDrift(snapshot({ providerBalance: 0, storedBalance: 0, ledgerBalance: 0 })),
    ).toEqual({ drifted: false, reason: "AGREES" });
  });
});

describe("the record it leaves behind", () => {
  it("states the disagreement in words, with the fee ambiguity named", () => {
    const verdict = classifyCardBalanceDrift(
      snapshot({ providerBalance: 1, storedBalance: 3000, ledgerBalance: 2999, feeTotal: -2500, currency: "NGN" }),
    );
    if (!verdict.drifted) throw new Error("expected drift");
    expect(verdict.detail).toContain("3000");
    expect(verdict.detail).toContain("1");
    expect(verdict.detail).toContain("2999");
    // The limitation is disclosed in the record rather than resolved silently one way.
    expect(verdict.detail).toMatch(/which side funded each fee/);
  });

  it("reports a one-kobo difference, because there is no tolerance band", () => {
    /*
     * Rounding to the minor unit is not a tolerance. A band is exactly where a real slow leak
     * would hide, so after rounding the comparison is exact.
     */
    const verdict = classifyCardBalanceDrift(
      snapshot({ providerBalance: 10, storedBalance: 10.01, ledgerBalance: 10.01 }),
    );
    expect(verdict.drifted).toBe(true);
    if (!verdict.drifted) throw new Error("expected drift");
    expect(verdict.storedMinusProvider).toBeCloseTo(0.01, 4);
  });
});
