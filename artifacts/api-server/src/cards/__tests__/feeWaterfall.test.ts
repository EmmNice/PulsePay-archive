/**
 * The maintenance-fee waterfall.
 *
 * ## What went wrong without it
 *
 * The fee was collected from the NGN wallet and nowhere else. Card #3 sat frozen holding **$2.18**
 * against a ~$2 fee, because its owner had **₦0.30** in their naira wallet — so the charge failed,
 * the card was frozen for non-payment, and the escalation began marching it toward termination.
 * Card #4 completed that journey and was terminated with a ₦5,000 balance on it.
 *
 * Neither customer was short of money. Both were short of money in the one place the code looked.
 *
 * The first test below is that exact card, because a fix that does not resolve the reported case is
 * not a fix.
 */
import { describe, expect, it } from "vitest";

import { explainPlan, isCollectable, planFeeCollection } from "../feeWaterfall";

/** ₦1,500 to the dollar, roughly the live rate. */
const FX = 1500;
const FEE = 2;

describe("the card that was actually frozen", () => {
  it("takes the fee from the card's own $2.18 instead of freezing it", () => {
    const plan = planFeeCollection({
      feeUsd: FEE,
      fxRate: FX,
      targetCard: { currency: "USD", balance: "2.18", status: "frozen" },
      walletNgn: "0.30", // the ₦0.30 that caused the freeze
    });
    expect(plan.source).toBe("usd_card");
    expect(plan.amount).toBe(2);
    expect(plan.currency).toBe("USD");
  });

  it("collects from a FROZEN card, which is the whole point", () => {
    /*
     * By the time a fee is overdue the card has usually already been frozen for non-payment. If a
     * frozen card could not be debited, the freeze would permanently prevent the payment that
     * lifts it — a trap with no exit, and precisely the state card #3 was in.
     */
    expect(isCollectable("frozen")).toBe(true);
    expect(isCollectable("active")).toBe(true);
    expect(isCollectable("freeze_pending")).toBe(true);
  });

  it("never collects from a terminated card", () => {
    // The issuer will not honour it, and that balance is money owed BACK to the customer.
    expect(isCollectable("terminated")).toBe(false);
    const plan = planFeeCollection({
      feeUsd: FEE,
      fxRate: FX,
      targetCard: { currency: "USD", balance: "5000", status: "terminated" },
      walletNgn: "0",
    });
    expect(plan.source).toBeNull();
  });
});

describe("the order is card, then other card, then wallet", () => {
  it("prefers the card's own balance even when the wallet could pay", () => {
    // The customer set that money aside for the card. Reaching into their main wallet first would
    // take from the account they need for everything else.
    const plan = planFeeCollection({
      feeUsd: FEE,
      fxRate: FX,
      targetCard: { currency: "USD", balance: "50", status: "active" },
      walletNgn: "1000000",
    });
    expect(plan.source).toBe("usd_card");
  });

  it("falls to a second NGN card when the target card cannot cover it", () => {
    const plan = planFeeCollection({
      feeUsd: FEE,
      fxRate: FX,
      targetCard: { currency: "USD", balance: "0.50", status: "active" },
      ngnCard: { balance: "10000", status: "active" },
      walletNgn: "1000000",
    });
    expect(plan.source).toBe("ngn_card");
    expect(plan.amount).toBe(3000); // 2 × 1500
  });

  it("falls to the wallet only when no card can pay", () => {
    const plan = planFeeCollection({
      feeUsd: FEE,
      fxRate: FX,
      targetCard: { currency: "USD", balance: "0", status: "active" },
      ngnCard: { balance: "10", status: "active" },
      walletNgn: "5000",
    });
    expect(plan.source).toBe("ngn_wallet");
    expect(plan.amount).toBe(3000);
  });

  it("tries a NGN target card's own balance at step one, not step two", () => {
    // Its own balance is still the first place to look, whatever the denomination.
    const plan = planFeeCollection({
      feeUsd: FEE,
      fxRate: FX,
      targetCard: { currency: "NGN", balance: "5000", status: "active" },
      walletNgn: "1000000",
    });
    expect(plan.source).toBe("ngn_card");
    expect(plan.amount).toBe(3000);
  });
});

describe("exact change and dust", () => {
  it("collects when the balance exactly equals the fee", () => {
    // `>=`, not `>`. A card with exactly the fee on it can pay it.
    const plan = planFeeCollection({
      feeUsd: FEE,
      fxRate: FX,
      targetCard: { currency: "USD", balance: "2.00", status: "active" },
      walletNgn: "0",
    });
    expect(plan.source).toBe("usd_card");
  });

  it("does not collect a cent short", () => {
    const plan = planFeeCollection({
      feeUsd: FEE,
      fxRate: FX,
      targetCard: { currency: "USD", balance: "1.99", status: "active" },
      walletNgn: "0",
    });
    expect(plan.source).toBeNull();
  });

  it("compares at two decimal places, not float precision", () => {
    /*
     * `0.1 + 0.2 > 0.3` in floating point. A fee comparison that inherits that will occasionally
     * refuse a card that can pay, and the customer gets frozen for a rounding artefact.
     */
    const plan = planFeeCollection({
      feeUsd: 0.3,
      fxRate: FX,
      targetCard: { currency: "USD", balance: 0.1 + 0.2, status: "active" },
      walletNgn: "0",
    });
    expect(plan.source).toBe("usd_card");
  });
});

describe("a bad FX rate collects nothing rather than pretending", () => {
  it.each([0, -1, NaN, Infinity])("refuses to convert at a rate of %o", (rate) => {
    /*
     * The dangerous failure. A zero rate makes `feeNgn` zero — so a naive implementation would
     * "successfully" debit ₦0, clear the arrears and record a charge, and the fee would be
     * permanently written off in silence. No source may be selected without a usable rate.
     */
    const plan = planFeeCollection({
      feeUsd: FEE,
      fxRate: rate as number,
      targetCard: { currency: "NGN", balance: "1000000", status: "active" },
      walletNgn: "1000000",
    });
    expect(plan.source).toBeNull();
    expect(plan.feeNgn).toBe(0);
  });

  it("still allows a USD card to pay, because that needs no conversion", () => {
    // A broken rate must not block the one source that does not depend on it.
    const plan = planFeeCollection({
      feeUsd: FEE,
      fxRate: 0,
      targetCard: { currency: "USD", balance: "10", status: "active" },
      walletNgn: "0",
    });
    expect(plan.source).toBe("usd_card");
    expect(plan.amount).toBe(2);
  });
});

describe("it refuses rather than guesses", () => {
  it("returns no source when nothing can cover the fee", () => {
    const plan = planFeeCollection({
      feeUsd: FEE,
      fxRate: FX,
      targetCard: { currency: "USD", balance: "0", status: "active" },
      walletNgn: "0",
    });
    expect(plan.source).toBeNull();
    expect(plan.amount).toBe(0);
  });

  it("never selects a source for a zero or negative fee", () => {
    // A zero fee should not produce a debit at all, and a negative one is a credit — neither is
    // this function's business, and acting on either would move money nobody asked to move.
    for (const feeUsd of [0, -5]) {
      const plan = planFeeCollection({
        feeUsd,
        fxRate: FX,
        targetCard: { currency: "USD", balance: "100", status: "active" },
        walletNgn: "1000000",
      });
      expect(plan.source, `fee ${feeUsd} selected a source`).toBeNull();
    }
  });

  it("survives null balances and a missing card", () => {
    const plan = planFeeCollection({
      feeUsd: FEE,
      fxRate: FX,
      targetCard: null,
      walletNgn: null as unknown as string,
    });
    expect(plan.source).toBeNull();
    expect(Number.isFinite(plan.amount)).toBe(true);
  });

  it("treats an unparseable balance as zero, never as available", () => {
    const plan = planFeeCollection({
      feeUsd: FEE,
      fxRate: FX,
      targetCard: { currency: "USD", balance: "not a number", status: "active" },
      walletNgn: "0",
    });
    expect(plan.source).toBeNull();
  });
});

describe("the plan explains itself", () => {
  it("records every source it considered and why each was rejected", () => {
    /*
     * The cron runs unattended. When a customer asks why their card was frozen, this is the only
     * answer that will exist — and "insufficient wallet balance" on a card holding $2.18 is what
     * would have exposed the original bug months earlier.
     */
    const plan = planFeeCollection({
      feeUsd: FEE,
      fxRate: FX,
      targetCard: { currency: "USD", balance: "0.50", status: "active" },
      ngnCard: { balance: "100", status: "active" },
      walletNgn: "200",
    });
    expect(plan.source).toBeNull();
    expect(plan.considered.map((c) => c.source)).toEqual(["usd_card", "ngn_card", "ngn_wallet"]);
    expect(plan.considered.every((c) => !c.usable)).toBe(true);
    expect(explainPlan(plan)).toContain("NSF");
    expect(explainPlan(plan)).toContain("insufficient");
  });

  it("names the source and amount when it succeeds", () => {
    const plan = planFeeCollection({
      feeUsd: FEE,
      fxRate: FX,
      targetCard: { currency: "USD", balance: "10", status: "active" },
      walletNgn: "0",
    });
    expect(explainPlan(plan)).toBe("collect $2.00 from usd_card");
  });
});

describe("the recorded figures reconcile", () => {
  it("carries the USD price, the NGN equivalent and the rate together", () => {
    /*
     * All three, on every plan. A row storing the naira and the dollars but not the rate between
     * them silently re-prices itself when the operator moves the rate — which is the exact defect
     * the maintenance charge already had once.
     */
    const plan = planFeeCollection({
      feeUsd: FEE,
      fxRate: FX,
      targetCard: { currency: "USD", balance: "10", status: "active" },
      walletNgn: "0",
    });
    expect(plan.feeUsd).toBe(2);
    expect(plan.feeNgn).toBe(3000);
    expect(plan.fxRate).toBe(FX);
    expect(round(plan.feeUsd * plan.fxRate)).toBe(plan.feeNgn);
  });
});

const round = (n: number) => Math.round(n * 100) / 100;
