/**
 * Fraud rule and scoring tests.
 *
 * Before this engine, the only risk control was `users.riskRating`, set by one
 * thing (three failed identity verifications) and read by one thing
 * (`enforceComplianceLimits`, which blocked BLOCKED users and failed OPEN).
 * Nothing looked at what a customer was doing with their money — no velocity, no
 * amount anomaly, no new-beneficiary check, and no record of a suspicious payment
 * having been allowed.
 *
 * `assess` is pure, so the thresholds are exercised directly here. Two properties
 * get particular attention:
 *
 * - **Evidence.** Every fired rule must carry the numbers it saw. An alert
 *   recording only "score 65" is an unfalsifiable accusation: a reviewer cannot
 *   distinguish a real pattern from a threshold set too low, and cannot tell which
 *   rule to loosen.
 * - **Tier independence.** The business tier is specified as unlimited spend.
 *   Unlimited must not mean unmonitored, so nothing here may consult tier limits.
 */

import { describe, it, expect, vi } from "vitest";

// engine.ts imports the shared db handle, which opens a real pg pool at module
// load. `assess` is pure and touches none of it, but the import must still resolve.
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
vi.mock("../../db", () => ({ db: {}, pool: {} }));

const {
  assess,
  THRESHOLDS,
  BLOCK_THRESHOLD,
  REVIEW_THRESHOLD,
} = await import("../engine");
type RiskContext = import("../engine").RiskContext;

const now = new Date("2026-08-12T12:00:00Z");

/** A long-standing, well-behaved customer making an ordinary payment. */
function baseline(over: Partial<RiskContext> = {}): RiskContext {
  return {
    userId: "u1",
    walletId: 1,
    action: "transfer.external",
    amount: 5_000,
    counterparty: "0123456789",
    ipAddress: "102.89.1.1",
    now,
    accountAgeDays: 400,
    riskRating: "LOW",
    pinAttempts: 0,
    reactivationLimitUntil: null,
    recentDebitCount: 1,
    recentDebitTotal: 2_000,
    recentDistinctCounterparties: 1,
    averageDebit: 6_000,
    daysSinceLastDebit: 1,
    isKnownCounterparty: true,
    nearMissRepeats: 0,
    ...over,
  };
}

const codes = (c: RiskContext) => assess(c).fired.map((r) => r.code);

describe("an ordinary payment is not flagged", () => {
  it("allows a routine transfer from an established customer", () => {
    const a = assess(baseline());
    expect(a.fired).toHaveLength(0);
    expect(a.score).toBe(0);
    expect(a.decision).toBe("ALLOW");
  });

  it("does not flag a customer with no history at all for a small payment", () => {
    // A brand-new customer's first ₦2,000 airtime purchase must not be treated as
    // an anomaly just because there is nothing to compare it against.
    const a = assess(
      baseline({ amount: 2_000, averageDebit: 0, daysSinceLastDebit: null, recentDebitCount: 0, recentDebitTotal: 0, accountAgeDays: 0 }),
    );
    expect(a.decision).toBe("ALLOW");
  });
});

describe("velocity", () => {
  it("flags too many debits in the window", () => {
    const a = assess(baseline({ recentDebitCount: THRESHOLDS.velocityCount + 1 }));
    expect(a.fired.map((r) => r.code)).toContain("VELOCITY_COUNT");
  });

  it("does not fire exactly at the threshold", () => {
    // Off-by-one here is the difference between flagging normal behaviour and not.
    expect(codes(baseline({ recentDebitCount: THRESHOLDS.velocityCount }))).not.toContain("VELOCITY_COUNT");
  });

  it("counts the pending amount toward the value ceiling, not just settled ones", () => {
    // Checking only what has already settled lets the largest payment of a burst
    // through, which is the one that matters.
    const a = assess(baseline({ recentDebitTotal: THRESHOLDS.velocityAmount - 1_000, amount: 50_000 }));
    expect(a.fired.map((r) => r.code)).toContain("VELOCITY_AMOUNT");
    const evidence = a.fired.find((r) => r.code === "VELOCITY_AMOUNT")!.evidence;
    expect(evidence.thisAmount).toBe(50_000);
  });
});

describe("amount anomaly", () => {
  it("flags a payment far above the customer's own average", () => {
    const a = assess(baseline({ averageDebit: 5_000, amount: 5_000 * THRESHOLDS.amountAnomalyMultiple }));
    expect(a.fired.map((r) => r.code)).toContain("AMOUNT_ANOMALY");
  });

  it("ignores the multiple below the absolute floor", () => {
    // 10x a ₦200 airtime habit is ₦2,000. Flagging that would bury real alerts
    // under the noise of every customer who ever makes a normal-sized payment.
    const a = assess(baseline({ averageDebit: 200, amount: 2_000 }));
    expect(a.fired.map((r) => r.code)).not.toContain("AMOUNT_ANOMALY");
  });

  it("does not divide by zero when there is no history", () => {
    const a = assess(baseline({ averageDebit: 0, amount: 5_000_000 }));
    expect(a.fired.map((r) => r.code)).not.toContain("AMOUNT_ANOMALY");
    expect(Number.isFinite(a.score)).toBe(true);
  });

  it("reports the multiple it computed as evidence", () => {
    const a = assess(baseline({ averageDebit: 10_000, amount: 150_000 }));
    const rule = a.fired.find((r) => r.code === "AMOUNT_ANOMALY")!;
    expect(rule.evidence.multiple).toBe(15);
    expect(rule.evidence.averageDebit).toBe(10_000);
  });
});

describe("account age and destination", () => {
  it("flags a large payment from a days-old account", () => {
    expect(codes(baseline({ accountAgeDays: 1, amount: THRESHOLDS.newAccountAmount }))).toContain(
      "NEW_ACCOUNT_LARGE",
    );
  });

  it("does not flag a large payment from an established account on age alone", () => {
    expect(codes(baseline({ accountAgeDays: 400, amount: 150_000, averageDebit: 140_000 }))).not.toContain(
      "NEW_ACCOUNT_LARGE",
    );
  });

  it("flags a large first payment to an unknown destination", () => {
    expect(
      codes(baseline({ isKnownCounterparty: false, amount: THRESHOLDS.newBeneficiaryAmount })),
    ).toContain("NEW_BENEFICIARY_LARGE");
  });

  it("does not flag a large payment to a destination they have used before", () => {
    expect(codes(baseline({ isKnownCounterparty: true, amount: 500_000 }))).not.toContain(
      "NEW_BENEFICIARY_LARGE",
    );
  });

  it("does not fire the beneficiary rule when there is no destination at all", () => {
    // Airtime and electricity have no counterparty account; treating null as
    // "unknown beneficiary" would flag every bill payment.
    expect(
      codes(baseline({ action: "bill.airtime", counterparty: null, isKnownCounterparty: false, amount: 200_000 })),
    ).not.toContain("NEW_BENEFICIARY_LARGE");
  });
});

describe("laundering shapes", () => {
  it("flags fan-out to many destinations in minutes", () => {
    expect(
      codes(baseline({ recentDistinctCounterparties: THRESHOLDS.fanoutDistinctCounterparties })),
    ).toContain("FANOUT_RECIPIENTS");
  });

  it("flags repeated payments sized just under a round threshold", () => {
    expect(codes(baseline({ nearMissRepeats: THRESHOLDS.structuringRepeats }))).toContain("STRUCTURING");
  });

  it("flags a dormant account suddenly moving money", () => {
    expect(
      codes(baseline({ daysSinceLastDebit: THRESHOLDS.dormantDays, amount: THRESHOLDS.dormantAmount })),
    ).toContain("DORMANT_REACTIVATION");
  });

  it("does not treat a never-used account as dormant", () => {
    // null means "never spent", which is a new customer, not a reactivated one —
    // already covered by NEW_ACCOUNT_LARGE.
    expect(codes(baseline({ daysSinceLastDebit: null, amount: 500_000 }))).not.toContain(
      "DORMANT_REACTIVATION",
    );
  });
});

describe("account-state signals", () => {
  it("weighs an existing HIGH compliance rating", () => {
    expect(codes(baseline({ riskRating: "HIGH" }))).toContain("RISK_RATING_HIGH");
  });

  it("flags recent failed PIN attempts", () => {
    // Guessing the PIN and then succeeding is the shape of an account takeover.
    expect(codes(baseline({ pinAttempts: 2 }))).toContain("RECENT_PIN_FAILURES");
  });

  it("flags a payment made from a just-changed device", () => {
    expect(
      codes(baseline({ reactivationLimitUntil: new Date(now.getTime() + 3600_000) })),
    ).toContain("DEVICE_RECENTLY_CHANGED");
  });

  it("ignores an expired device-change window", () => {
    expect(
      codes(baseline({ reactivationLimitUntil: new Date(now.getTime() - 3600_000) })),
    ).not.toContain("DEVICE_RECENTLY_CHANGED");
  });
});

describe("scoring and decisions", () => {
  it("allows below the review threshold", () => {
    const a = assess(baseline({ reactivationLimitUntil: new Date(now.getTime() + 3600_000) }));
    expect(a.score).toBeLessThan(REVIEW_THRESHOLD);
    expect(a.decision).toBe("ALLOW");
  });

  it("does not raise an alert on a single moderate rule", () => {
    // One moderate signal is not enough. A large payment to a new destination is
    // something ordinary customers do constantly; alerting on it alone would
    // produce a queue nobody could work through, which is how real alerts get
    // missed.
    const a = assess(baseline({ isKnownCounterparty: false, amount: 150_000, averageDebit: 140_000 }));
    expect(a.fired.map((r) => r.code)).toEqual(["NEW_BENEFICIARY_LARGE"]);
    expect(a.score).toBeLessThan(REVIEW_THRESHOLD);
    expect(a.decision).toBe("ALLOW");
  });

  it("reviews, not blocks, a payment with two corroborating signals", () => {
    // REVIEW must let the money move. A heuristic that stops payments at moderate
    // confidence would block far more real customers than fraudsters, so this band
    // records and escalates rather than refusing.
    // Established account, but a burst of value in half an hour to a destination
    // it has never paid before.
    const a = assess(
      baseline({
        isKnownCounterparty: false,
        amount: 150_000,
        averageDebit: 140_000,
        recentDebitTotal: THRESHOLDS.velocityAmount,
      }),
    );
    expect(a.fired.map((r) => r.code).sort()).toEqual(["NEW_BENEFICIARY_LARGE", "VELOCITY_AMOUNT"]);
    expect(a.score).toBeGreaterThanOrEqual(REVIEW_THRESHOLD);
    expect(a.score).toBeLessThan(BLOCK_THRESHOLD);
    expect(a.decision).toBe("REVIEW");
  });

  it("blocks a payment that trips several serious rules at once", () => {
    // A day-old account emptying itself to four new destinations in minutes.
    const a = assess(
      baseline({
        accountAgeDays: 0,
        amount: 400_000,
        isKnownCounterparty: false,
        recentDebitCount: 9,
        recentDebitTotal: 600_000,
        recentDistinctCounterparties: 5,
        averageDebit: 3_000,
      }),
    );
    expect(a.score).toBeGreaterThanOrEqual(BLOCK_THRESHOLD);
    expect(a.decision).toBe("BLOCK");
  });

  it("caps the score at 100 so it stays a comparable figure", () => {
    const a = assess(
      baseline({
        accountAgeDays: 0, amount: 5_000_000, isKnownCounterparty: false,
        recentDebitCount: 50, recentDebitTotal: 5_000_000, recentDistinctCounterparties: 20,
        averageDebit: 1_000, daysSinceLastDebit: 120, riskRating: "HIGH",
        pinAttempts: 5, nearMissRepeats: 9,
        reactivationLimitUntil: new Date(now.getTime() + 3600_000),
      }),
    );
    expect(a.score).toBe(100);
  });

  it("keeps BLOCK strictly above REVIEW, or the decisions collapse", () => {
    expect(BLOCK_THRESHOLD).toBeGreaterThan(REVIEW_THRESHOLD);
  });
});

describe("every alert carries usable evidence", () => {
  it("gives each fired rule a reason and the numbers behind it", () => {
    const a = assess(
      baseline({ accountAgeDays: 1, amount: 300_000, isKnownCounterparty: false, recentDebitCount: 8 }),
    );
    expect(a.fired.length).toBeGreaterThan(0);
    for (const rule of a.fired) {
      expect(rule.reason.length).toBeGreaterThan(10);
      expect(Object.keys(rule.evidence).length).toBeGreaterThan(0);
      expect(rule.weight).toBeGreaterThan(0);
    }
  });

  it("never puts a raw card number or full PAN in a reason", () => {
    // Alert text is shown in the admin console and copied into tickets.
    const a = assess(baseline({ counterparty: "4111111111111111", isKnownCounterparty: false, amount: 200_000 }));
    for (const rule of a.fired) {
      expect(rule.reason).not.toMatch(/\d{13,19}/);
    }
  });
});

describe("tier independence", () => {
  it("scores identically regardless of what the customer is allowed to spend", () => {
    // RiskContext deliberately has no tier or limit field. A business account with
    // unlimited spend must be monitored exactly like everyone else — "unlimited"
    // is a limits decision, not a licence to skip fraud controls.
    const suspicious = {
      accountAgeDays: 1, amount: 9_000_000, isKnownCounterparty: false,
      recentDebitCount: 12, recentDistinctCounterparties: 8,
    };
    const a = assess(baseline(suspicious));
    expect(a.decision).toBe("BLOCK");
    expect(Object.keys(a.context)).not.toContain("kycTier");
    expect(Object.keys(a.context)).not.toContain("dailyLimit");
  });
});
