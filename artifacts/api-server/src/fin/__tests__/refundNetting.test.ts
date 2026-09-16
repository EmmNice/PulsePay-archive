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
import { categorise, moneyDirection, netMoneyFlow, type MoneyFlow } from "../categorise.js";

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

  it("no longer counts a generic reversal as income", () => {
    /*
     * This test used to pin the opposite, and said so: "leaves a generic reversal as income, which
     * is a known and deliberate gap … pinned so that moving it is a deliberate act with this test
     * as the prompt". This is that deliberate act.
     *
     * The blocker was that two paths write `reversal` and it could not be established FROM THE CODE
     * whether the original debit survives as `completed`. It has now been established for both, and
     * they agree:
     *
     *   · a card-funding reversal reverses `card_funding`, which is `flow: "internal"` — so it was
     *     never in either total and there is nothing for the reversal to be
     *   · a 9PSB payout reversal happens because the payout did not, and those debits are `failed`
     *     or `pending`, which `isSettled` already excludes
     *
     * Live examples of each, from the wallet this was found on: "Refund — card funding failed at
     * issuer" and "Refund — bank transfer not processed by 9PSB (wallet_requery: responseCode 43,
     * transaction not found)". Neither is income by any reading.
     *
     * It was costing ₦8,608 of one customer's ₦38,708 reported September income — 22% of it was
     * their own money coming back from payments that failed.
     */
    const cat = categorise(tx("reversal"));
    expect(cat.flow).toBe("refund");
    // Nothing to subtract from: the charge it reverses was never counted. Same shape as bill_refund.
    expect(cat.offsets).toBeFalsy();
  });

  it("keeps a reversal out of BOTH totals, not just out of income", () => {
    /*
     * The failure mode worth guarding against is a half-fix: moving it off income but letting it
     * subtract from spending, which would understate what the customer spent by the same amount it
     * used to overstate what they received.
     */
    const totals = netMoneyFlow([tx("reversal"), tx("credit")]);
    // The helper's rows are ₦2,000 each, so the genuine credit and only that.
    expect(totals.moneyIn).toBe(2000);
    expect(totals.moneyOut).toBe(0);
    expect(totals.excluded.refunds).toBe(1);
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


/**
 * The netting itself, now that it is one function.
 * ─────────────────────────────────────────────────────────────────────────────
 * The classification above was right all along. What went wrong is that only ONE of the two
 * places that added money up applied it.
 *
 * `/api/money/summary` netted refunds off spending. Fin's context had its own loop —
 * `if (isCredit(tx)) income else expenses` — and a refund's flow is neither `in` nor `out`, so
 * every refund credit fell into the `else` and was added to EXPENSES. On a day whose debits were
 * mostly failed purchases that had already been refunded, that counted the same money twice.
 *
 * The customer asked how much had left their account that day, was told ₦27,621.00, and the
 * header of the same screen said ₦13,866.00. Asked to explain the gap, Fin described the refunds
 * correctly — while still quoting the figure that had double-counted them.
 *
 * These tests are written against `netMoneyFlow` because it is now the only implementation.
 */
describe("netMoneyFlow", () => {
  const at = "2026-09-05T10:00:00.000Z";
  const row = (type: string, amount: string, direction: "CREDIT" | "DEBIT", status = "completed") =>
    ({ type, amount, direction, status, createdAt: at });

  it("cancels a charge against its refund instead of adding them together", () => {
    const totals = netMoneyFlow([
      row("card_issuance_fee", "2000", "DEBIT"),
      row("card_issuance_refund", "2000", "CREDIT"),
    ]);

    expect(totals.moneyOut).toBe(0);
    // And not as income either: the customer earned nothing, they were made whole.
    expect(totals.moneyIn).toBe(0);
    // The fully-refunded row is absent rather than shown as ₦0.00.
    expect(totals.categories).toEqual([]);
  });

  it("never adds a refund to spending", () => {
    // The exact defect: the pre-fix loop returned 4,000 here.
    const totals = netMoneyFlow([
      row("card_issuance_fee", "2000", "DEBIT"),
      row("card_issuance_refund", "2000", "CREDIT"),
      row("airtime", "500", "DEBIT"),
    ]);
    expect(totals.moneyOut).toBe(500);
  });

  it("drops a bill refund entirely, because its charge was already excluded", () => {
    /*
     * A failed bill keeps its debit row at full value with status `refunded`, which is not a
     * settled status — so the debit is already out of the totals. Subtracting the credit as well
     * would drive Airtime negative for money that was never counted.
     */
    const totals = netMoneyFlow([
      row("airtime", "5000", "DEBIT", "refunded"),
      row("bill_refund", "5000", "CREDIT"),
    ]);

    expect(totals.moneyOut).toBe(0);
    expect(totals.moneyIn).toBe(0);
    expect(totals.excluded.unsettled).toBe(1);
    expect(totals.excluded.refunds).toBe(1);
  });

  it("never reports negative spending when a refund crosses a period boundary", () => {
    // Only the refund falls in this window; its charge was last month. "You spent −₦2,000" is
    // not a sentence, and a negative slice cannot be drawn.
    const totals = netMoneyFlow([row("card_issuance_refund", "2000", "CREDIT")]);
    expect(totals.moneyOut).toBe(0);
    expect(totals.categories).toEqual([]);
  });

  it("does not count money whose outcome is unknown", () => {
    for (const status of ["pending", "processing", "failed", ""]) {
      const totals = netMoneyFlow([row("airtime", "1000", "DEBIT", status)]);
      expect(totals.moneyOut).toBe(0);
      expect(totals.excluded.unsettled).toBe(1);
    }
  });

  it("does not count moving money between the customer's own pockets", () => {
    const totals = netMoneyFlow([
      row("card_funding", "5000", "DEBIT"),
      row("vault_deposit", "10000", "DEBIT"),
    ]);
    expect(totals.moneyOut).toBe(0);
    expect(totals.excluded.internal).toBe(2);
  });

  it("keeps the transaction count on a row it has reduced to nothing", () => {
    /*
     * A charge and its refund are two things that happened and that the customer can go and
     * look at. The row is hidden when the net reaches zero; the count is never decremented,
     * because a figure against "0 transactions" reads as a bug.
     */
    const totals = netMoneyFlow([
      row("card_issuance_fee", "2000", "DEBIT"),
      row("card_issuance_refund", "500", "CREDIT"),
    ]);
    expect(totals.categories).toEqual([
      { key: "fees", label: "Fees and charges", total: 1500, count: 2 },
    ]);
  });

  it("orders categories largest first", () => {
    const totals = netMoneyFlow([
      row("airtime", "100", "DEBIT"),
      row("electricity", "900", "DEBIT"),
    ]);
    expect(totals.categories.map((c) => c.key)).toEqual(["electricity", "airtime"]);
  });

  it("counts real income as income", () => {
    const totals = netMoneyFlow([row("funding", "50000", "CREDIT")]);
    expect(totals.moneyIn).toBe(50000);
    expect(totals.moneyOut).toBe(0);
  });
});

/**
 * Which side of the ledger a row is printed on.
 *
 * Separate from the totals, and it was wrong in a way the totals could not reveal: `isCredit`
 * asks `flow === "in"`, so a refund — which is neither `in` nor `out` — came out as a debit.
 * Fin's transaction list showed a customer's own refund as `-₦2,000.00 | Bill refund`: money
 * leaving, for money that had come back.
 */
describe("moneyDirection", () => {
  it("shows a refund as money arriving", () => {
    expect(moneyDirection({ type: "bill_refund", direction: "CREDIT" })).toBe("in");
    expect(moneyDirection({ type: "card_issuance_refund", direction: "CREDIT" })).toBe("in");
  });

  it("still shows spending as money leaving", () => {
    expect(moneyDirection({ type: "airtime", direction: "DEBIT" })).toBe("out");
  });

  it("follows the ledger for a movement between the customer's own pockets", () => {
    // Card funding and a card withdrawal are one category moving opposite ways, and neither is
    // spending — so the sign has to come from the row, not from the category.
    expect(moneyDirection({ type: "card_funding", direction: "DEBIT" })).toBe("out");
    expect(moneyDirection({ type: "card_withdrawal", direction: "CREDIT" })).toBe("in");
  });
});
