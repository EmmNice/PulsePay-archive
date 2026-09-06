/**
 * Refunds are an expense cancelled, not income.
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS BUG SURVIVED
 *
 * A refunded ₦2,000 card fee appeared TWICE on one screen: ₦2,000 under "Fees and charges" as
 * money spent, and ₦2,000 under "Money in" as money earned. Net change came out correct,
 * because the two errors cancelled — so every total a developer would sanity-check agreed,
 * while both category rows lied.
 *
 * The classification is pure, so the netting rule is asserted here directly rather than through
 * the endpoint. What the endpoint does with a `refund` flow is asserted in
 * money-summary-netting.test.ts.
 */

import { describe, it, expect } from "vitest";
import { categorise, type MoneyFlow } from "../categorise.js";

function tx(type: string, direction: "CREDIT" | "DEBIT" = "CREDIT") {
  return { type, direction, amount: "2000", status: "completed" };
}

describe("refund classification", () => {
  it("does not treat a card fee refund as income", () => {
    const cat = categorise(tx("card_issuance_refund"));
    expect(cat.flow).toBe("refund" satisfies MoneyFlow);
    expect(cat.flow).not.toBe("in");
  });

  it("points a card fee refund at the category that holds the charge", () => {
    /*
     * The `card_issuance_fee` debit stays `completed`, so it IS counted under Fees. The refund
     * must subtract from Fees specifically — subtracting from anywhere else, or nowhere, leaves
     * the customer looking at a fee they did not ultimately pay.
     */
    expect(categorise(tx("card_issuance_refund")).offsets).toBe("fees");
  });

  it("offsets NOTHING for a bill refund, because its charge was never counted", () => {
    /*
     * The opposite case, and getting it backwards is the more dangerous direction. A failed
     * bill's debit row is flipped to `status: "refunded"`, which `isSettled` already excludes.
     * Subtracting the refund from a category would drive it negative for money that was never
     * counted — so the credit is dropped too and the pair nets to zero by both legs being
     * absent.
     */
    const cat = categorise(tx("bill_refund"));
    expect(cat.flow).toBe("refund");
    expect(cat.offsets).toBeFalsy();
  });

  it("leaves a generic reversal as income, which is a known and deliberate gap", () => {
    /*
     * Two different paths write `reversal` and I could not establish from the code whether the
     * original wallet debit survives as `completed` in either. Guessing would make Net change
     * wrong by the reversal amount, which is worse than the present overstatement of Money in.
     *
     * Pinned so that moving it is a deliberate act with this test as the prompt, rather than
     * something that drifts.
     */
    expect(categorise(tx("reversal")).flow).toBe("in");
  });

  it("still treats real income as income", () => {
    for (const type of ["transfer_in", "funding", "topup", "credit"]) {
      expect(categorise(tx(type)).flow).toBe("in");
    }
  });

  it("still treats the fee charges themselves as spending", () => {
    for (const type of ["card_issuance_fee", "card_maintenance_fee", "card_failed_txn_fee"]) {
      const cat = categorise(tx(type, "DEBIT"));
      expect(cat.flow).toBe("out");
      expect(cat.key).toBe("fees");
    }
  });

  it("does not turn an unknown credit into a refund", () => {
    /*
     * The fallback must stay `in`. Classifying an unrecognised credit as a refund would have it
     * silently subtract from a category — inventing a reduction in spending from a row nothing
     * understands.
     */
    expect(categorise(tx("some_future_credit_type")).flow).toBe("in");
  });
});
