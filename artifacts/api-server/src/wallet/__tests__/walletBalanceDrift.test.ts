import { describe, it, expect } from "vitest";

import {
  classifyWalletBalanceDrift,
  type WalletBalanceSnapshot,
  type WalletLedgerRow,
} from "../balanceDrift";

const row = (
  id: number,
  direction: "CREDIT" | "DEBIT",
  amount: number,
  before: number | null,
  after: number | null,
): WalletLedgerRow => ({ id, direction, amount, balanceBefore: before, balanceAfter: after });

const snap = (storedBalance: number, rows: WalletLedgerRow[]): WalletBalanceSnapshot => ({
  walletId: 1,
  currency: "NGN",
  storedBalance,
  rows,
});

describe("a continuous chain that ends at the stored balance", () => {
  it("agrees", () => {
    const v = classifyWalletBalanceDrift(
      snap(1800, [
        row(1, "CREDIT", 5000, 1800, 6800),
        row(2, "DEBIT", 5000, 6800, 1800),
      ]),
    );
    expect(v.drifted).toBe(false);
    expect((v as any).reason).toBe("AGREES");
  });
});

describe("the wallet-1 gap: ₦5,000 left with no row", () => {
  const verdict = classifyWalletBalanceDrift(
    snap(1800, [
      row(13, "CREDIT", 800, 6000, 6800),
      row(17, "DEBIT", 0, 1800, 1800),
    ]),
  );

  it("is a drift", () => {
    expect(verdict.drifted).toBe(true);
  });

  it("names it a continuity break", () => {
    expect((verdict as any).kinds).toContain("CONTINUITY_BREAK");
  });

  it("localises the break to the two rows and the missing amount", () => {
    const v = verdict as any;
    expect(v.breaks).toHaveLength(1);
    expect(v.breaks[0]).toMatchObject({
      previousRowId: 13,
      rowId: 17,
      expectedOpening: 6800,
      actualOpening: 1800,
      delta: -5000,
    });
  });

  it("is high, not critical: the customer is short, PulsePay is not over-exposed", () => {
    expect((verdict as any).severity).toBe("high");
    expect((verdict as any).netUnexplained).toBe(-5000);
  });
});

describe("money that appeared with no row is critical", () => {
  it("flags an unbacked surplus as critical", () => {
    const v = classifyWalletBalanceDrift(
      snap(6800, [
        row(1, "CREDIT", 800, 1000, 1800),
        row(2, "CREDIT", 0, 6800, 6800),
      ]),
    ) as any;
    expect(v.drifted).toBe(true);
    expect(v.kinds).toContain("CONTINUITY_BREAK");
    expect(v.netUnexplained).toBe(5000);
    expect(v.severity).toBe("critical");
  });
});

describe("the stored balance against where the chain ends", () => {
  it("flags stored ABOVE the ledger head as critical (spendable, unbacked)", () => {
    const v = classifyWalletBalanceDrift(
      snap(2000, [row(1, "CREDIT", 1000, 0, 1000)]),
    ) as any;
    expect(v.kinds).toContain("STORED_ABOVE_LEDGER");
    expect(v.storedMinusLedgerHead).toBe(1000);
    expect(v.severity).toBe("critical");
  });

  it("flags stored BELOW the ledger head as high (customer short)", () => {
    const v = classifyWalletBalanceDrift(
      snap(500, [row(1, "CREDIT", 1000, 0, 1000)]),
    ) as any;
    expect(v.kinds).toContain("STORED_BELOW_LEDGER");
    expect(v.storedMinusLedgerHead).toBe(-500);
    expect(v.severity).toBe("high");
  });
});

describe("a row whose own arithmetic is wrong", () => {
  it("is flagged with the discrepancy", () => {
    const v = classifyWalletBalanceDrift(
      snap(900, [row(7, "CREDIT", 1000, 0, 900)]),
    ) as any;
    expect(v.kinds).toContain("ROW_ARITHMETIC");
    expect(v.arithmetic).toHaveLength(1);
    expect(v.arithmetic[0]).toMatchObject({ rowId: 7, discrepancy: -100 });
  });
});

describe("a wallet with no snapshot-bearing rows", () => {
  it("agrees quietly when the balance is zero", () => {
    const v = classifyWalletBalanceDrift(snap(0, []));
    expect(v.drifted).toBe(false);
    expect((v as any).reason).toBe("NOT_VERIFIABLE");
  });

  it("is a critical finding when it holds money with no ledger at all", () => {
    const v = classifyWalletBalanceDrift(snap(5000, [])) as any;
    expect(v.drifted).toBe(true);
    expect(v.kinds).toContain("STORED_ABOVE_LEDGER");
    expect(v.severity).toBe("critical");
    expect(v.netUnexplained).toBe(5000);
  });

  it("is high when the stored balance is negative with no ledger", () => {
    const v = classifyWalletBalanceDrift(snap(-100, [])) as any;
    expect(v.kinds).toContain("STORED_BELOW_LEDGER");
    expect(v.severity).toBe("high");
  });
});

describe("legacy rows without snapshots are skipped, not guessed", () => {
  it("checks continuity only across rows that carry snapshots", () => {
    const v = classifyWalletBalanceDrift(
      snap(1800, [
        row(1, "CREDIT", 5000, 1800, 6800),
        row(2, "DEBIT", 5000, null, null),
        row(3, "CREDIT", 0, 6800, 6800),
        row(4, "DEBIT", 5000, 6800, 1800),
      ]),
    );
    expect(v.drifted).toBe(false);
  });
});

describe("float dust is not a discrepancy", () => {
  it("compares in kobo, so binary noise does not read as drift", () => {
    const rowLevel = classifyWalletBalanceDrift(
      snap(0.08, [row(1, "CREDIT", 0.01, 0.07, 0.08)]),
    );
    expect(rowLevel.drifted).toBe(false);

    const chain = classifyWalletBalanceDrift(
      snap(0.08, [
        row(1, "CREDIT", 0.07, 0, 0.07),
        row(2, "CREDIT", 0.01, 0.07, 0.08),
      ]),
    );
    expect(chain.drifted).toBe(false);
  });
});
