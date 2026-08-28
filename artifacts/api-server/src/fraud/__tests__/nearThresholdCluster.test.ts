/**
 * A gap in how the engine scores: every rule in engine.ts is a hard gate, so
 * nothing is scored for how close a value came to a threshold — only for
 * crossing it. Correct for each rule alone; "4 debits in 30 minutes" is
 * ordinary, and a rule that scored it partially would flag most customers most
 * days.
 *
 * The gap it leaves: a customer who deliberately keeps every signal just under
 * its own line scores exactly 0, no matter how suspicious the combination is.
 * 4 debits (velocity floor 5) totalling ₦199,999 in the window (floor
 * ₦200,000), the last one to a brand-new destination for ₦99,999 (floor
 * ₦100,000), from an account 2 days old (floor 3 days), passes every existing
 * rule untouched — despite sitting at the edge of four independent gates on the
 * same request.
 *
 * `NEAR_THRESHOLD_CLUSTER` does not lower any existing threshold — that would
 * raise the false-positive rate for ordinary customers, the opposite of what a
 * containment control is for. It adds one signal: how many of the independent
 * gates in engine.ts were hugging their own line (≥85% of it) at once. Three or
 * more simultaneously is the signal a customer with nothing to hide has no
 * reason to produce.
 */
import { describe, it, expect, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
vi.mock("../../db", () => ({ db: {}, pool: {} }));

const { assess, THRESHOLDS } = await import("../engine");
type RiskContext = import("../engine").RiskContext;

const now = new Date("2026-08-12T12:00:00Z");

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

/** The find(): the exact evasion scenario the module docblock describes. */
function structuredEvasion(): RiskContext {
  return baseline({
    accountAgeDays: 2, // floor is 3 — hugs the new-account gate
    amount: 99_999, // floor for new-beneficiary is 100_000 — hugs it
    counterparty: "9988776655",
    isKnownCounterparty: false, // required for the new-beneficiary signal to count
    recentDebitCount: 4, // floor is 5 — hugs the velocity-count gate
    recentDebitTotal: 100_000, // + amount = 199_999, floor 200_000 — hugs it
  });
}

describe("a customer hugging every threshold at once", () => {
  it("scores zero from every EXISTING rule alone — this is the gap", () => {
    const ctx = structuredEvasion();
    const result = assess(ctx);
    const codes = result.fired.map((f) => f.code);
    expect(codes).not.toContain("VELOCITY_COUNT");
    expect(codes).not.toContain("VELOCITY_AMOUNT");
    expect(codes).not.toContain("NEW_ACCOUNT_LARGE");
    expect(codes).not.toContain("NEW_BENEFICIARY_LARGE");
  });

  it("is still caught, by the new signal", () => {
    const result = assess(structuredEvasion());
    expect(result.fired.map((f) => f.code)).toContain("NEAR_THRESHOLD_CLUSTER");
    expect(result.decision).not.toBe("ALLOW");
  });

  it("names how many signals clustered, in the evidence a reviewer sees", () => {
    const result = assess(structuredEvasion());
    const fired = result.fired.find((f) => f.code === "NEAR_THRESHOLD_CLUSTER");
    expect(fired?.evidence.nearMisses).toBeGreaterThanOrEqual(THRESHOLDS.nearThresholdSignalCount);
  });
});

describe("an ordinary customer never trips this rule by accident", () => {
  it("a single near-miss signal is not enough on its own", () => {
    // Only the velocity count is close to its gate; everything else ordinary.
    const ctx = baseline({ recentDebitCount: 4 });
    expect(assess(ctx).fired.map((f) => f.code)).not.toContain("NEAR_THRESHOLD_CLUSTER");
  });

  it("two near-miss signals together are still not enough", () => {
    const ctx = baseline({
      recentDebitCount: 4,
      accountAgeDays: 2,
      amount: 100, // below the new-account amount floor, so that signal alone does not count
    });
    expect(assess(ctx).fired.map((f) => f.code)).not.toContain("NEAR_THRESHOLD_CLUSTER");
  });

  it("a well-established customer making a normal large payment is unaffected", () => {
    const ctx = baseline({ amount: 50_000, averageDebit: 45_000 });
    expect(assess(ctx).fired.map((f) => f.code)).not.toContain("NEAR_THRESHOLD_CLUSTER");
  });
});

describe("crossing a threshold outright still fires that rule too, alongside the cluster signal", () => {
  it("does not replace VELOCITY_COUNT when the count is actually exceeded, not just close", () => {
    const ctx = structuredEvasion();
    const overThreshold = assess({ ...ctx, recentDebitCount: THRESHOLDS.velocityCount + 1 });
    expect(overThreshold.fired.map((f) => f.code)).toContain("VELOCITY_COUNT");
  });
});

describe("the near-threshold ratio is configurable and the rule respects it exactly", () => {
  it("does not count a signal sitting comfortably below the near-threshold ratio", () => {
    // 60% of the velocity floor, 60% of the new-account amount floor — nowhere
    // near either the hard gate or the 85% near-miss ratio.
    const ctx = baseline({
      recentDebitCount: Math.floor(THRESHOLDS.velocityCount * 0.6),
      accountAgeDays: 2,
      amount: THRESHOLDS.newAccountAmount * 0.6,
      counterparty: "1112223334",
      isKnownCounterparty: false,
    });
    expect(assess(ctx).fired.map((f) => f.code)).not.toContain("NEAR_THRESHOLD_CLUSTER");
  });
});
