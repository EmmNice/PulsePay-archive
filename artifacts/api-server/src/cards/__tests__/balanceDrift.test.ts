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
    expect(verdict.kinds).toContain("STORED_ABOVE_PROVIDER");
    expect(verdict.kinds).toContain("LEDGER_DISAGREES_WITH_STORED");
    expect(verdict.storedMinusProvider).toBe(2999);
    expect(verdict.storedMinusLedger).toBe(1);
    expect(verdict.ledgerMinusProvider).toBe(2998);
  });

  it("calls it critical, because a withdrawal is validated against the stored figure", () => {
    const verdict = classifyCardBalanceDrift(snapshot({ providerBalance: 1, storedBalance: 3000, ledgerBalance: 3000 }));
    if (!verdict.drifted) throw new Error("expected drift");
    expect(verdict.severity).toBe("critical");
  });

  it("calls the opposite direction high, not critical", () => {
    const verdict = classifyCardBalanceDrift(snapshot({ providerBalance: 50, storedBalance: 10, ledgerBalance: 10 }));
    if (!verdict.drifted) throw new Error("expected drift");
    expect(verdict.kinds).toEqual(["STORED_BELOW_PROVIDER"]);
    expect(verdict.severity).toBe("high");
  });

  it("finds a purely internal disagreement even when the issuer agrees with the stored figure", () => {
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
    const verdict = classifyCardBalanceDrift(
      snapshot({ providerBalance: 3.9299999999999997, storedBalance: 3.93, ledgerBalance: 3.93 }),
    );
    expect(verdict).toEqual({ drifted: false, reason: "AGREES" });
  });

  it("does NOT treat an unreadable provider as agreement", () => {
    expect(classifyCardBalanceDrift(snapshot({ providerBalance: null }))).toEqual({
      drifted: false,
      reason: "PROVIDER_UNREADABLE",
    });
  });

  it("explains away a gap that is exactly an authorised, unsettled withdrawal", () => {
    const verdict = classifyCardBalanceDrift(
      snapshot({ providerBalance: 10, storedBalance: 9, ledgerBalance: 9, pendingWithdrawalAmount: 1 }),
    );
    expect(verdict).toEqual({ drifted: false, reason: "IN_FLIGHT_EXPLAINS_IT" });
  });

  it("does not let an in-flight withdrawal excuse a gap of a different size", () => {
    const verdict = classifyCardBalanceDrift(
      snapshot({ providerBalance: 10, storedBalance: 5, ledgerBalance: 5, pendingWithdrawalAmount: 1 }),
    );
    expect(verdict.drifted).toBe(true);
  });

  it("does not let an in-flight withdrawal excuse a gap in the OTHER direction", () => {
    const verdict = classifyCardBalanceDrift(
      snapshot({ providerBalance: 9, storedBalance: 10, ledgerBalance: 10, pendingWithdrawalAmount: 1 }),
    );
    expect(verdict.drifted).toBe(true);
    if (!verdict.drifted) throw new Error("expected drift");
    expect(verdict.kinds).toContain("STORED_ABOVE_PROVIDER");
  });

  it("does not manufacture drift from fee rows", () => {
    const verdict = classifyCardBalanceDrift(snapshot({ feeTotal: -2500 }));
    expect(verdict).toEqual({ drifted: false, reason: "AGREES" });
  });

  it("reports a zero-balance card as agreeing rather than as unreadable", () => {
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
    expect(verdict.detail).toMatch(/which side funded each fee/);
  });

  it("reports a one-kobo difference, because there is no tolerance band", () => {
    const verdict = classifyCardBalanceDrift(
      snapshot({ providerBalance: 10, storedBalance: 10.01, ledgerBalance: 10.01 }),
    );
    expect(verdict.drifted).toBe(true);
    if (!verdict.drifted) throw new Error("expected drift");
    expect(verdict.storedMinusProvider).toBeCloseTo(0.01, 4);
  });
});
