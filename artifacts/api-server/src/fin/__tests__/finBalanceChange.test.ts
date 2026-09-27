import { describe, it, expect } from "vitest";

import {
  balanceEffect,
  buildBalanceReconciliation,
  buildDailyBalanceChanges,
  MAX_BALANCE_MOVEMENTS,
} from "../balanceChange.js";

function tx(over: Record<string, unknown> = {}) {
  return {
    amount: "1500.00",
    type: "airtime",
    direction: "DEBIT",
    status: "completed",
    createdAt: new Date("2026-09-27T08:00:00.000Z"),
    note: null,
    availableBalanceBefore: "10000.00",
    availableBalanceAfter: "8500.00",
    ...over,
  } as any;
}

const reconcile = (over: Record<string, unknown> = {}) =>
  buildBalanceReconciliation({
    fromLabel: "at the end of 2026-09-26",
    fromBalance: 10_000,
    toLabel: "now",
    toBalance: 7_250,
    transactions: [],
    ...(over as any),
  });

describe("the balance effect of a row comes from the row", () => {
  it("uses the before and after columns, which are authoritative", () => {
    expect(balanceEffect(tx()).effect).toBe(-1500);
    expect(balanceEffect(tx()).fromLedger).toBe(true);
  });

  it("reads a credit as an increase", () => {
    const credit = tx({
      type: "transfer_in",
      direction: "CREDIT",
      availableBalanceBefore: "8500.00",
      availableBalanceAfter: "12000.00",
    });
    expect(balanceEffect(credit).effect).toBe(3500);
  });

  it("captures an internal movement, which spending figures deliberately exclude", () => {
    // A vault deposit is not spending, but it absolutely moves the wallet balance. Reusing the
    // spending rules here would under-account by every such transfer.
    const deposit = tx({
      type: "vault_deposit",
      availableBalanceBefore: "8500.00",
      availableBalanceAfter: "3500.00",
    });
    expect(balanceEffect(deposit).effect).toBe(-5000);
  });

  it("falls back to a signed amount when the columns are absent, and says so", () => {
    const legacy = tx({ availableBalanceBefore: null, availableBalanceAfter: null });
    const result = balanceEffect(legacy);
    expect(result.effect).toBe(-1500);
    expect(result.fromLedger).toBe(false);
  });

  it("signs the fallback by direction of money, not by the amount's sign", () => {
    const credit = tx({
      type: "transfer_in",
      direction: "CREDIT",
      amount: "2000.00",
      availableBalanceBefore: null,
      availableBalanceAfter: null,
    });
    expect(balanceEffect(credit).effect).toBe(2000);
  });
});

describe("a change that is fully explained is reported as such", () => {
  const airtime = tx({
    type: "airtime",
    amount: "1500.00",
    availableBalanceBefore: "10000.00",
    availableBalanceAfter: "8500.00",
  });
  const transfer = tx({
    type: "transfer_out",
    amount: "1250.00",
    availableBalanceBefore: "8500.00",
    availableBalanceAfter: "7250.00",
  });

  it("accounts for the whole difference", () => {
    const r = reconcile({ transactions: [airtime, transfer] });
    expect(r.observedChange).toBe(-2750);
    expect(r.accountedChange).toBe(-2750);
    expect(r.unexplained).toBe(0);
    expect(r.fullyExplained).toBe(true);
  });

  it("itemises the movements that caused it", () => {
    const r = reconcile({ transactions: [airtime, transfer] });
    expect(r.movementCount).toBe(2);
    expect(r.movements.map((m) => m.amount)).toEqual([1500, 1250]);
    expect(r.movements.every((m) => m.direction === "out")).toBe(true);
  });

  it("orders movements largest first", () => {
    const r = reconcile({ transactions: [transfer, airtime] });
    expect(r.movements[0]!.amount).toBe(1500);
  });

  it("carries the two balances and their labels", () => {
    const r = reconcile({ transactions: [airtime, transfer] });
    expect(r.fromBalance).toBe(10_000);
    expect(r.toBalance).toBe(7_250);
    expect(r.fromLabel).toBe("at the end of 2026-09-26");
    expect(r.toLabel).toBe("now");
  });
});

describe("a change that is NOT fully explained says so, and does not close the gap", () => {
  it("reports the remainder rather than absorbing it", () => {
    // The brief's case: ₦2,000 of movements against a ₦2,750 fall. The missing ₦750 must be
    // stated, not attributed to something plausible.
    const partial = tx({
      amount: "2000.00",
      availableBalanceBefore: "10000.00",
      availableBalanceAfter: "8000.00",
    });
    const r = reconcile({ transactions: [partial] });
    expect(r.observedChange).toBe(-2750);
    expect(r.accountedChange).toBe(-2000);
    expect(r.unexplained).toBe(-750);
    expect(r.fullyExplained).toBe(false);
  });

  it("does not inflate a movement to make the arithmetic balance", () => {
    const partial = tx({
      amount: "2000.00",
      availableBalanceBefore: "10000.00",
      availableBalanceAfter: "8000.00",
    });
    const r = reconcile({ transactions: [partial] });
    expect(r.movements[0]!.amount).toBe(2000);
  });

  it("reports the entire change as unexplained when there are no movements", () => {
    const r = reconcile({ transactions: [] });
    expect(r.accountedChange).toBe(0);
    expect(r.unexplained).toBe(-2750);
    expect(r.fullyExplained).toBe(false);
    expect(r.movementCount).toBe(0);
  });

  it("treats a sub-kobo difference as rounding, not as a missing transaction", () => {
    const r = buildBalanceReconciliation({
      fromLabel: "then",
      fromBalance: 10_000,
      toLabel: "now",
      toBalance: 9_000.004,
      transactions: [
        tx({ availableBalanceBefore: "10000.00", availableBalanceAfter: "9000.00" }),
      ],
    });
    expect(r.fullyExplained).toBe(true);
  });

  it("counts rows that needed the fallback, so a silent inference is visible", () => {
    const r = reconcile({
      transactions: [
        tx({ availableBalanceBefore: null, availableBalanceAfter: null }),
        tx(),
      ],
    });
    expect(r.rowsWithoutLedgerEffect).toBe(1);
  });

  it("reports zero fallbacks when every row carries its own balance columns", () => {
    expect(reconcile({ transactions: [tx(), tx()] }).rowsWithoutLedgerEffect).toBe(0);
  });
});

describe("the itemised movements", () => {
  it("skips a row that moved nothing", () => {
    const r = reconcile({
      transactions: [tx({ availableBalanceBefore: "8500.00", availableBalanceAfter: "8500.00" })],
    });
    expect(r.movementCount).toBe(0);
  });

  it("caps the list and says it was capped, while still accounting for all of it", () => {
    const many = Array.from({ length: MAX_BALANCE_MOVEMENTS + 3 }, () =>
      tx({ availableBalanceBefore: "1000.00", availableBalanceAfter: "900.00" }),
    );
    const r = reconcile({ transactions: many });
    expect(r.movements).toHaveLength(MAX_BALANCE_MOVEMENTS);
    expect(r.truncated).toBe(true);
    expect(r.movementCount).toBe(MAX_BALANCE_MOVEMENTS + 3);
    expect(r.accountedChange).toBe(-100 * (MAX_BALANCE_MOVEMENTS + 3));
  });

  it("carries the counterparty and the status as recorded", () => {
    const r = reconcile({
      transactions: [tx({ counterparty: "Ada Obi", status: "pending" })],
    });
    expect(r.movements[0]!.counterparty).toBe("Ada Obi");
    expect(r.movements[0]!.status).toBe("pending");
  });

  it("does not leak an account number through the counterparty", () => {
    const r = reconcile({ transactions: [tx({ counterparty: "Ada Obi 0123456789" })] });
    expect(r.movements[0]!.counterparty).not.toMatch(/\d{4,}/);
  });
});

describe("day by day balance movement", () => {
  const dayOf = (d: Date) => d.toISOString().slice(0, 10);

  it("reports each day's change against the previous close", () => {
    const changes = buildDailyBalanceChanges({
      dailyBalances: [
        { date: "2026-09-26", closing: 7_000 },
        { date: "2026-09-25", closing: 10_000 },
      ],
      transactions: [
        tx({
          createdAt: new Date("2026-09-26T10:00:00.000Z"),
          availableBalanceBefore: "10000.00",
          availableBalanceAfter: "7000.00",
        }),
      ],
      dayOf,
    });
    expect(changes).toHaveLength(1);
    expect(changes[0]!.date).toBe("2026-09-26");
    expect(changes[0]!.change).toBe(-3_000);
    expect(changes[0]!.accounted).toBe(-3_000);
    expect(changes[0]!.fullyExplained).toBe(true);
    expect(changes[0]!.movementCount).toBe(1);
  });

  it("flags a day it cannot fully account for", () => {
    const changes = buildDailyBalanceChanges({
      dailyBalances: [
        { date: "2026-09-26", closing: 7_000 },
        { date: "2026-09-25", closing: 10_000 },
      ],
      transactions: [
        tx({
          createdAt: new Date("2026-09-26T10:00:00.000Z"),
          availableBalanceBefore: "10000.00",
          availableBalanceAfter: "9000.00",
        }),
      ],
      dayOf,
    });
    expect(changes[0]!.accounted).toBe(-1_000);
    expect(changes[0]!.unexplained).toBe(-2_000);
    expect(changes[0]!.fullyExplained).toBe(false);
  });

  it("drops the oldest snapshot, which has no earlier close to compare against", () => {
    const changes = buildDailyBalanceChanges({
      dailyBalances: [
        { date: "2026-09-26", closing: 7_000 },
        { date: "2026-09-25", closing: 10_000 },
        { date: "2026-09-24", closing: 12_000 },
      ],
      transactions: [],
      dayOf,
    });
    expect(changes.map((c) => c.date)).toEqual(["2026-09-26", "2026-09-25"]);
  });

  it("does not attribute one day's transactions to another", () => {
    const changes = buildDailyBalanceChanges({
      dailyBalances: [
        { date: "2026-09-26", closing: 7_000 },
        { date: "2026-09-25", closing: 10_000 },
      ],
      transactions: [
        tx({
          createdAt: new Date("2026-09-25T10:00:00.000Z"),
          availableBalanceBefore: "12000.00",
          availableBalanceAfter: "10000.00",
        }),
      ],
      dayOf,
    });
    expect(changes[0]!.movementCount).toBe(0);
    expect(changes[0]!.accounted).toBe(0);
  });

  it("returns nothing when there is only one snapshot", () => {
    expect(
      buildDailyBalanceChanges({
        dailyBalances: [{ date: "2026-09-26", closing: 7_000 }],
        transactions: [],
        dayOf,
      }),
    ).toEqual([]);
  });
});
